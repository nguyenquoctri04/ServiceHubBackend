import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { parseRedisUrl } from '@app/common';
import { SnapshotBuilderService } from './snapshot-builder.service';
import { GeminiProviderService } from './gemini-provider.service';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import {
  InsightFeedbackDto,
  ProviderInsight,
  ProviderInsightSnapshot,
} from './dto/provider-insight.dto';

const CACHE_TTL_SECONDS = 6 * 3600; // 6 giờ
const MAX_IN_MEMORY_CACHE_ENTRIES = 500;

@Injectable()
export class ProviderInsightsService implements OnModuleDestroy {
  private readonly logger = new Logger(ProviderInsightsService.name);
  private redisClient: Redis | null = null;
  private isDestroyed = false;
  private readonly inMemoryCache = new Map<string, { data: ProviderInsight; expiresAt: number }>();

  constructor(
    private readonly snapshotBuilder: SnapshotBuilderService,
    private readonly geminiProvider: GeminiProviderService,
    private readonly configService: ConfigService,
    @Optional() private readonly auditEmitter?: AuditEmitterService,
  ) {
    const redisUrl =
      this.configService.get<string>('REDIS_CACHE_URL') ||
      process.env.REDIS_CACHE_URL ||
      'redis://localhost:6379';

    try {
      const redisOpts = parseRedisUrl(redisUrl);
      this.redisClient = new Redis({
        ...redisOpts,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: Math.max(redisOpts.connectTimeout ?? 0, 5000),
        retryStrategy: (times: number) =>
          this.isDestroyed ? null : Math.min(times * 2000, 30000),
      });
      this.redisClient.on('error', () => {
        // Ngăn unhandled 'error' event làm crash process; retryStrategy tự xử lý reconnect
      });
      this.redisClient.connect().catch(() => {
        this.logger.warn('Redis cache offline; using in-memory insight cache fallback.');
      });
    } catch {
      this.redisClient = null;
    }
  }

  /**
   * Lấy insight cho Provider (Cache-first, Variance filter, 3-tier fallback)
   */
  async getProviderInsight(
    providerId: string,
    period?: string,
    propertyId?: string,
    serviceId?: string,
    actorId?: string,
  ): Promise<ProviderInsight | null> {
    const startTime = Date.now();
    this.logger.debug(
      `[AI_INSIGHT_START] Provider: ${providerId}, Period: ${period || 'current'}, Property: ${propertyId || 'all'}, Service: ${serviceId || 'all'}`,
    );

    // 0. Kiểm tra Kill-switch theo Spec (FEATURE_PROVIDER_AI_INSIGHTS=false)
    const isKillSwitch =
      this.configService.get<string>('FEATURE_PROVIDER_AI_INSIGHTS') === 'false' ||
      process.env.FEATURE_PROVIDER_AI_INSIGHTS === 'false';
    if (isKillSwitch) {
      this.logger.warn('FEATURE_PROVIDER_AI_INSIGHTS=false: AI Insights block is disabled by kill-switch.');
      return null;
    }

    // 1. Xây dựng facts snapshot
    const snapshot = await this.snapshotBuilder.buildSnapshot(
      providerId,
      period,
      propertyId,
      serviceId,
      actorId,
    );

    const cacheKey = `sh:insight:v5:${providerId}:${snapshot.period}:${snapshot.snapshotHash}`;

    // 2. Kiểm tra Cache trước
    const cached = await this.getFromCache(cacheKey);
    if (cached) {
      this.logger.debug(
        `[AI_INSIGHT_CACHE_HIT] Provider: ${providerId}, Engine: ${cached.modelMetadata?.engine || 'cache'}, Latency: ${Date.now() - startTime}ms. 0 tokens consumed.`,
      );
      return cached;
    }

    // 3. Đánh giá ngưỡng biến động (Anomaly Variance Filter)
    const hasVariance =
      Math.abs(snapshot.revenue.deltaPercent) >= 5.0 ||
      snapshot.contracts.expiringCount > 0 ||
      snapshot.violations.reportedCount > 0;

    this.logger.debug(
      `[AI_VARIANCE_FILTER] Provider: ${providerId} (${snapshot.providerType}), deltaPercent: ${snapshot.revenue.deltaPercent}%, expiring: ${snapshot.contracts.expiringCount}, violations: ${snapshot.violations.reportedCount}, Decision: ${hasVariance ? 'INVOKE_LLM' : 'TIER3_RULE_BASED (0-token)'}`,
    );

    // Nếu biến động nhẹ (< 5%) và không có rủi ro: Kích hoạt ngay Tầng 3 Rule-based Insight (0 token)
    if (!hasVariance) {
      const deterministicInsight = this.generateDeterministicInsight(
        snapshot,
        'RULE_BASED',
        'Số liệu vận hành & doanh thu duy trì ổn định.',
      );
      await this.saveToCache(cacheKey, deterministicInsight);
      this.logger.debug(
        `[AI_TIER3_RULE_BASED_SUCCESS] Provider: ${providerId}, Time: ${Date.now() - startTime}ms, ActionsCount: ${deterministicInsight.actionIntents.length}`,
      );
      return deterministicInsight;
    }

    // 4. Gọi LLM qua GeminiProviderService (Tầng 1 & Tầng 2)
    const modelResult = await this.geminiProvider.generateInsight(snapshot);
    if (modelResult) {
      const completeInsight: ProviderInsight = {
        ...modelResult.insight,
        dataStatus: 'COMPLETE',
        asOf: new Date().toISOString(),
        modelMetadata: {
          engine: modelResult.model,
          promptVersion: 'v1.0.0',
          generationTimeMs: modelResult.latencyMs,
        },
      };
      await this.saveToCache(cacheKey, completeInsight);

      this.logger.debug(
        `[AI_LLM_EVALUATION] Provider: ${providerId}, Engine: ${modelResult.model}, LLMLatency: ${modelResult.latencyMs}ms, TotalTime: ${Date.now() - startTime}ms, DriversCount: ${completeInsight.revenueDrivers.length}, ActionsCount: ${completeInsight.actionIntents.length}, HighPriorityActions: ${completeInsight.actionIntents.filter((a) => a.priority === 'HIGH').length}`,
      );
      return completeInsight;
    }

    // 5. Nếu cả 2 tầng LLM đều lỗi/quá tải: Graceful Degradation kích hoạt Tầng 3 (Fail-Open)
    this.logger.warn(
      `[AI_DEGRADED_FALLBACK] Provider: ${providerId}, LLM calls failed/exhausted. Activating Fail-Open Tier 3 in ${Date.now() - startTime}ms.`,
    );
    const degradedInsight = this.generateDeterministicInsight(
      snapshot,
      'DEGRADED',
      'Tổng hợp số liệu vận hành:',
    );
    await this.saveToCache(cacheKey, degradedInsight);
    return degradedInsight;
  }

  /**
   * Ghi nhận phản hồi của Provider đối với nhận định AI
   */
  async recordFeedback(providerId: string, dto: InsightFeedbackDto): Promise<{ success: boolean }> {
    this.logger.log(
      `[AI_FEEDBACK_RECORDED] Provider: ${providerId}, Rating: ${dto.rating}, Reason: ${dto.reason || 'None'}, Ref: ${dto.insightRef}`,
    );

    if (this.auditEmitter) {
      this.auditEmitter.emit({
        userId: providerId,
        action: 'INSIGHT_FEEDBACK',
        entityType: 'ProviderInsight',
        entityId: dto.insightRef,
        newData: { rating: dto.rating, reason: dto.reason },
        description: `Provider feedback on AI insight: ${dto.rating}`,
      });
    }

    // Nếu người dùng đánh giá nhận định không chính xác (INACCURATE), chủ động xóa cache
    // để lượt truy cập kế tiếp không phục vụ lại kết quả cũ bị phàn nàn
    if (dto.rating === 'INACCURATE') {
      await this.invalidateProviderCache(providerId);
    }

    return { success: true };
  }

  /**
   * Sinh nhận định dựa trên quy tắc số học xác thực (Tầng 3 - 0 token)
   */
  private generateDeterministicInsight(
    snapshot: ProviderInsightSnapshot,
    status: 'RULE_BASED' | 'DEGRADED',
    prefixNote: string,
  ): ProviderInsight {
    const isExternal = snapshot.providerType === 'EXTERNAL_SERVICE';
    const rev = snapshot.revenue;
    const currentFmt = new Intl.NumberFormat('vi-VN').format(rev.currentMonth);
    const deltaSign = rev.deltaPercent >= 0 ? '+' : '';
    const unpaidAmount = rev.unpaidAmount || 0;
    const unpaidFmt = new Intl.NumberFormat('vi-VN').format(unpaidAmount);
    const pendingViolations =
      snapshot.violations?.pendingCount ??
      snapshot.contracts?.pendingViolationCount ??
      snapshot.contracts?.violationCount ??
      0;
    const totalViolations =
      snapshot.violations?.reportedCount ??
      snapshot.contracts?.violationCount ??
      pendingViolations;

    let diagnosis = '';
    const drivers = [];
    const actionIntents = [];

    if (isExternal) {
      // === NHÁNH DỊCH VỤ NGOÀI (EXTERNAL_SERVICE) ===
      const topExpiring = snapshot.contracts.topExpiring?.[0];
      const hasExpiring = Boolean(topExpiring);
      const topExpiringNote = topExpiring
        ? `, cùng gói dịch vụ ${topExpiring.contractNumber || 'định kỳ'} sắp hết hạn`
        : '';

      if (pendingViolations > 0 && unpaidAmount > 0) {
        diagnosis = `Dịch vụ Tiện ích đối mặt với áp lực kép về uy tín và thanh khoản: Tồn đọng ${unpaidFmt} VNĐ nợ cước dịch vụ đe dọa ngân sách cung ứng vật tư, trong khi có ${pendingViolations} vụ khiếu nại SLA dịch vụ chờ xử lý để bảo vệ uy tín thương hiệu${topExpiringNote}. Doanh thu kỳ đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%).`;
      } else if (pendingViolations > 0) {
        diagnosis = `Bảo vệ uy tín thương hiệu và chuẩn hóa SLA dịch vụ: Có ${pendingViolations} phản ánh của cư dân chờ giải quyết. Doanh thu kỳ đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%)${topExpiringNote}.`;
      } else if (unpaidAmount > 0) {
        diagnosis = `Thu hồi dòng tiền cung ứng dịch vụ là ưu tiên trọng tâm: Tồn đọng ${unpaidFmt} VNĐ nợ cước dịch vụ tiện ích cần đôn đốc thanh toán. Doanh thu kỳ đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%)${topExpiringNote}.`;
      } else if (hasExpiring) {
        diagnosis = `Giữ chân khách hàng định kỳ là trọng tâm kỳ ${snapshot.period}: Doanh thu kỳ ${snapshot.period} đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%). Đơn vị có gói dịch vụ ${topExpiring?.contractNumber || 'định kỳ'} sắp đến hạn cần chủ động chăm sóc để tái ký gia hạn.`;
      } else {
        diagnosis = `Hoạt động cung ứng dịch vụ tiện ích cư dân kỳ ${snapshot.period} diễn ra ổn định: Doanh thu kỳ ${snapshot.period} đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%). Các hợp đồng dịch vụ duy trì tốt và không phát sinh khiếu nại SLA.`;
      }

      // Drivers cho External Service
      if (rev.deltaAmount !== 0) {
        drivers.push({
          claim:
            rev.deltaAmount < 0
              ? `Tổn thất doanh thu dịch vụ so với kỳ trước do giảm sút đơn hoàn tất`
              : `Doanh thu tăng trưởng nhờ mở rộng hợp đồng dịch vụ định kỳ và bán lẻ tiện ích`,
          impactAmount: rev.deltaAmount,
          direction: rev.deltaAmount > 0 ? ('POSITIVE' as const) : ('NEGATIVE' as const),
          sourceRef: `billing:invoices:${snapshot.period}`,
          confidence: 1.0,
        });
      }

      if (unpaidAmount > 0) {
        drivers.push({
          claim: `Dòng tiền cung ứng bị phong tỏa do nợ cước: ${unpaidFmt} VNĐ`,
          impactAmount: -unpaidAmount,
          direction: 'NEGATIVE' as const,
          sourceRef: `billing:invoices:unpaid`,
          confidence: 1.0,
        });
      }

      if (pendingViolations > 0) {
        drivers.push({
          claim: `Rủi ro tổn hại hợp đồng định kỳ: Có ${pendingViolations} vụ khiếu nại dịch vụ / SLA chờ xử lý${
            totalViolations > pendingViolations ? ` (trên tổng số ${totalViolations} vụ ghi nhận)` : ''
          }`,
          impactAmount: 0,
          direction: 'NEGATIVE' as const,
          sourceRef: `contracts:violations`,
          confidence: 1.0,
        });
      }

      // Action Intents cho External Service
      // 1. Gia hạn gói dịch vụ
      if (hasExpiring && topExpiring) {
        const cleanContractId =
          topExpiring.contractId && /^[a-zA-Z0-9_-]+$/.test(topExpiring.contractId)
            ? topExpiring.contractId
            : null;
        const targetRoute = cleanContractId
          ? `/provider/contracts/${cleanContractId}`
          : '/provider/contracts';
        const hasViolation = Boolean(topExpiring.hasViolation);
        const expDescription = hasViolation
          ? `Gói dịch vụ có khiếu nại (${topExpiring.violationType || 'chất lượng/thời gian'}). Cần xử lý thỏa đáng sự cố trước khi mời khách hàng tái ký gia hạn.`
          : topExpiring.daysUntilExpiration === 0
          ? 'Gói dịch vụ định kỳ hết hạn hôm nay. Cần liên hệ khách hàng để xác nhận tiếp tục cung ứng.'
          : `Gói dịch vụ định kỳ sắp hết hạn trong ${topExpiring.daysUntilExpiration} ngày. Cần liên hệ chăm sóc khách hàng để gia hạn hợp đồng.`;

        actionIntents.push({
          id: `intent-expiring-${cleanContractId || 'latest'}`,
          priority: 'HIGH' as const,
          title: `Gia hạn ${topExpiring.contractNumber || 'Gói dịch vụ định kỳ'}${
            hasViolation ? ' - Lưu ý xử lý khiếu nại' : ''
          }`,
          description: expDescription,
          intentType: 'PREFILL_CONTRACT_AMENDMENT' as const,
          targetRoute,
          prefilledPayload: hasViolation ? { extensionMonths: 6, resolveSlaFirst: true } : { extensionMonths: 6 },
          requiresConfirmation: true,
        });
      }

      // 2. Thu hồi nợ cước dịch vụ
      if (unpaidAmount > 0) {
        actionIntents.push({
          id: 'intent-unpaid-invoices',
          priority: (unpaidAmount > 10000000 ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
          title: `Đôn đốc thu hồi ${unpaidFmt} VNĐ nợ cước dịch vụ`,
          description: `Tồn đọng hóa đơn dịch vụ chưa thanh toán. Gửi thông báo nhắc cước để đảm bảo dòng tiền cung ứng vật tư.`,
          intentType: 'VIEW_INVOICE_DETAIL' as const,
          targetRoute: '/provider/billing?status=OVERDUE',
          prefilledPayload: {},
          requiresConfirmation: true,
        });
      }

      // 3. Xử lý khiếu nại SLA dịch vụ
      if (pendingViolations > 0) {
        actionIntents.push({
          id: 'intent-pending-violations',
          priority: 'HIGH' as const,
          title: `Xử lý ${pendingViolations} vụ khiếu nại dịch vụ / vi phạm SLA`,
          description: `Có ${pendingViolations} phản ánh chất lượng dịch vụ hoặc vi phạm thời hạn từ cư dân đang chờ Ban điều hành giải quyết.`,
          intentType: 'VIEW_CONTRACT_DETAIL' as const,
          targetRoute: '/provider/violations?status=REPORTED',
          prefilledPayload: {},
          requiresConfirmation: true,
        });
      }

      // 4. Tối ưu combo trên Catalog
      actionIntents.push({
        id: 'intent-optimize-catalog',
        priority: 'MEDIUM' as const,
        title: `Tối ưu gói combo dịch vụ trên Catalog`,
        description: `Rà soát lại biểu giá dịch vụ, đóng gói combo tiện ích định kỳ (vệ sinh + giặt rèm) để gia tăng giá trị đơn hàng bình quân.`,
        intentType: 'VIEW_CONTRACT_DETAIL' as const,
        targetRoute: '/provider/catalog',
        prefilledPayload: {},
        requiresConfirmation: true,
      });

    } else {
      // === NHÁNH QUẢN LÝ LƯU TRÚ (PROPERTY_MANAGER) ===
      const occupancy = snapshot.occupancy.occupancyRate;
      const totalRooms = snapshot.occupancy.totalRooms;
      const occupiedRooms = snapshot.occupancy.occupiedRooms;
      const reservedRooms = snapshot.occupancy.reservedRooms ?? 0;
      const emptyRooms =
        snapshot.occupancy.vacantRooms ?? Math.max(0, totalRooms - occupiedRooms);
      const churnNote =
        snapshot.contracts.churnPercent && snapshot.contracts.churnPercent > 0
          ? ` (tỷ lệ thanh lý/hết hạn kỳ trước ${snapshot.contracts.churnPercent}%)`
          : '';
      const topExpiringViolation =
        snapshot.contracts.topExpiring?.[0]?.hasViolation
          ? ` Lưu ý đặc biệt: Căn hộ ${snapshot.contracts.topExpiring[0].roomName} sắp hết hạn nhưng có vi phạm (${snapshot.contracts.topExpiring[0].violationType || 'an ninh/trật tự'}) cần tái đàm phán nghiêm ngặt.`
          : '';
      const unrecordedMeters = Math.max(
        0,
        (snapshot.meters?.totalMeters || 0) - (snapshot.meters?.recordedMeters || 0),
      );

      if (rev.deltaPercent < -15 && emptyRooms > 0) {
        diagnosis = `Điểm nghẽn lấp đầy và tắc nghẽn thanh khoản: Doanh thu kỳ ${snapshot.period} đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%), hụt dòng tiền chủ yếu do còn ${emptyRooms}/${totalRooms} phòng trống sẵn sàng chưa khai thác${reservedRooms > 0 ? ` (${reservedRooms} phòng khác đang giữ chỗ chờ hoàn tất hợp đồng)` : ''}, kết hợp ${unpaidFmt} VNĐ nợ cước quá hạn làm đóng băng dòng tiền thực thu. Cần tái cấu trúc chính sách cọc và đóng gói tiện ích từ Catalog để kích cầu lấp đầy phòng thay vì hạ giá niêm yết.${topExpiringViolation}`;
      } else if (snapshot.contracts.topExpiring?.[0]?.hasViolation) {
        diagnosis = `Cảnh báo rủi ro an ninh và tái ký hợp đồng: Doanh thu kỳ ${snapshot.period} đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%). Cơ sở cần tập trung xử lý ${unpaidFmt} VNĐ nợ cước${pendingViolations > 0 ? ` và ${pendingViolations} vụ vi phạm hợp đồng` : ''}.${topExpiringViolation}`;
      } else if (unpaidAmount > 0 || pendingViolations > 0) {
        diagnosis = `Dòng tiền và kỷ luật lưu trú cần được củng cố: Doanh thu kỳ ${snapshot.period} đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%). Cơ sở cần tập trung xử lý ${unpaidFmt} VNĐ nợ cước chưa thu${pendingViolations > 0 ? ` và ${pendingViolations} vụ vi phạm hợp đồng đang chờ giải quyết` : ''}.${topExpiringViolation}`;
      } else {
        diagnosis = `Hiệu suất khai thác cơ sở lưu trú kỳ ${snapshot.period} duy trì nhịp độ ổn định: Doanh thu kỳ ${snapshot.period} đạt ${currentFmt} VNĐ (${deltaSign}${rev.deltaPercent}%). Công suất phòng đạt ${occupancy}% (${occupiedRooms}/${totalRooms} phòng).${topExpiringViolation}`;
      }

      // Drivers cho Property Manager
      if (emptyRooms > 0 && rev.deltaAmount < 0) {
        drivers.push({
          claim: `Tổn thất cơ hội từ ${emptyRooms} phòng trống (thất thoát doanh thu tiềm năng lớn do công suất chỉ đạt ${occupancy}%)`,
          impactAmount: rev.deltaAmount,
          direction: 'NEGATIVE' as const,
          sourceRef: `occupancy:vacant_rooms:opportunity_loss`,
          confidence: 1.0,
        });
      } else if (rev.deltaAmount !== 0) {
        drivers.push({
          claim:
            rev.deltaAmount < 0
              ? `Doanh thu sụt giảm do chỉ có ${occupiedRooms}/${totalRooms} phòng phát sinh hợp đồng`
              : `Doanh thu tăng trưởng nhờ duy trì ổn định hợp đồng lưu trú`,
          impactAmount: rev.deltaAmount,
          direction: rev.deltaAmount > 0 ? ('POSITIVE' as const) : ('NEGATIVE' as const),
          sourceRef: `billing:invoices:${snapshot.period}`,
          confidence: 1.0,
        });
      }

      if (unpaidAmount > 0) {
        drivers.push({
          claim: `Dòng tiền bị phong tỏa do nợ cước: ${unpaidFmt} VNĐ (tê liệt thanh khoản chi trả vận hành)`,
          impactAmount: -unpaidAmount,
          direction: 'NEGATIVE' as const,
          sourceRef: `billing:invoices:unpaid`,
          confidence: 1.0,
        });
      }

      if (pendingViolations > 0) {
        drivers.push({
          claim: `Kỷ luật & Tranh chấp: Có ${pendingViolations} vụ vi phạm hợp đồng chờ xử lý${
            totalViolations > pendingViolations ? ` (trên tổng số ${totalViolations} vụ ghi nhận)` : ''
          }`,
          impactAmount: 0,
          direction: 'NEGATIVE' as const,
          sourceRef: `contracts:violations`,
          confidence: 1.0,
        });
      }

      // Action Intents cho Property Manager
      // 1. Hợp đồng hết hạn
      if (snapshot.contracts.topExpiring.length > 0) {
        const top = snapshot.contracts.topExpiring[0];
        const cleanContractId =
          top.contractId && /^[a-zA-Z0-9_-]+$/.test(top.contractId) ? top.contractId : null;
        const targetRoute = cleanContractId
          ? `/provider/contracts/${cleanContractId}`
          : '/provider/contracts';
        const hasViolation = Boolean(top.hasViolation);
        const expDescription = hasViolation
          ? `Căn hộ có vi phạm ${top.violationType || 'an ninh/nội quy'}. Cần xem xét kỹ trước khi gia hạn hoặc làm thủ tục bàn giao trả phòng.`
          : top.daysUntilExpiration === 0
          ? 'Hợp đồng hết hạn hôm nay. Cần xác nhận gia hạn hoặc làm thủ tục bàn giao trả phòng.'
          : `Hợp đồng sắp hết hạn trong ${top.daysUntilExpiration} ngày. Cần liên hệ khách thuê để xác nhận gia hạn.`;

        const intentTitle = hasViolation
          ? `Tái đàm phán / Bàn giao ${top.roomName} (${top.contractNumber || 'Hợp đồng'}) - Cảnh báo vi phạm`
          : `Gia hạn / Bàn giao ${top.roomName} (${top.contractNumber || 'Hợp đồng'})`;

        actionIntents.push({
          id: `intent-expiring-${cleanContractId || 'latest'}`,
          priority: 'HIGH' as const,
          title: intentTitle,
          description: expDescription,
          intentType: 'PREFILL_CONTRACT_AMENDMENT' as const,
          targetRoute,
          prefilledPayload: hasViolation ? { extensionMonths: 12, requireSecurityClause: true } : { extensionMonths: 12 },
          requiresConfirmation: true,
        });
      }

      // 2. Đôn đốc thu hồi nợ cước
      if (unpaidAmount > 0) {
        actionIntents.push({
          id: 'intent-unpaid-invoices',
          priority: (unpaidAmount > 10000000 ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
          title: `Đôn đốc thu hồi ${unpaidFmt} VNĐ nợ cước`,
          description: `Tồn đọng hóa đơn chưa thanh toán. Gửi thông báo nhắc cước để đảm bảo dòng tiền cơ sở.`,
          intentType: 'VIEW_INVOICE_DETAIL' as const,
          targetRoute: '/provider/billing?status=OVERDUE',
          prefilledPayload: {},
          requiresConfirmation: true,
        });
      }

      // 3. Xử lý vi phạm hợp đồng
      if (pendingViolations > 0) {
        actionIntents.push({
          id: 'intent-pending-violations',
          priority: 'HIGH' as const,
          title: `Xử lý ${pendingViolations} vụ vi phạm hợp đồng`,
          description: `Có ${pendingViolations} vụ vi phạm hợp đồng của khách thuê đang chờ Ban quản lý xác minh và chế tài.`,
          intentType: 'VIEW_CONTRACT_DETAIL' as const,
          targetRoute: '/provider/violations?status=REPORTED',
          prefilledPayload: {},
          requiresConfirmation: true,
        });
      }

      // 4. Lấp đầy phòng trống: Rà soát bảng giá & dịch vụ
      if (occupancy < 50 && emptyRooms > 0) {
        actionIntents.push({
          id: 'intent-rebalance-pricing',
          priority: 'MEDIUM' as const,
          title: `Rà soát bảng giá cho ${emptyRooms} phòng trống`,
          description: `Tỷ lệ lấp đầy cơ sở đang ở mức ${occupancy}%. Rà soát lại đơn giá phòng hoặc đóng gói dịch vụ đi kèm để kích cầu thuê.`,
          intentType: 'VIEW_CONTRACT_DETAIL' as const,
          targetRoute: '/provider/catalog',
          prefilledPayload: {},
          requiresConfirmation: true,
        });
      }

      // 5. Chốt số công tơ điện nước
      if (unrecordedMeters > 0) {
        actionIntents.push({
          id: 'intent-unrecorded-meters',
          priority: 'MEDIUM' as const,
          title: `Chốt số công tơ cho ${unrecordedMeters} phòng/đồng hồ`,
          description: `Kỳ này còn ${unrecordedMeters} chỉ số điện nước chưa được ghi nhận. Chốt số định kỳ để phát hành hóa đơn đúng chu kỳ.`,
          intentType: 'VIEW_CONTRACT_DETAIL' as const,
          targetRoute: '/provider/meter-reading',
          prefilledPayload: {},
          requiresConfirmation: true,
        });
      }
    }

    const summary = prefixNote ? `${prefixNote} ${diagnosis}` : diagnosis;

    return {
      summary,
      revenueDrivers: drivers,
      actionIntents,
      dataStatus: status,
      asOf: new Date().toISOString(),
      modelMetadata: {
        engine: 'deterministic-rule-engine',
        promptVersion: 'v1.0.0',
        generationTimeMs: 0,
      },
    };
  }

  private async getFromCache(key: string): Promise<ProviderInsight | null> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const raw = await this.redisClient.get(key);
        if (raw) {
          return JSON.parse(raw);
        }
      } catch (err: any) {
        this.logger.warn(`Redis get cache error: ${err?.message || err}`);
      }
    }

    // In-memory fallback
    const entry = this.inMemoryCache.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      return entry.data;
    }
    return null;
  }

  private async saveToCache(key: string, data: ProviderInsight): Promise<void> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        await this.redisClient.setex(key, CACHE_TTL_SECONDS, JSON.stringify(data));
        return;
      } catch (err: any) {
        this.logger.warn(`Redis set cache error: ${err?.message || err}`);
      }
    }

    // In-memory fallback (bounded + purge expired)
    const now = Date.now();
    for (const [k, entry] of this.inMemoryCache.entries()) {
      if (entry.expiresAt <= now) {
        this.inMemoryCache.delete(k);
      }
    }
    if (!this.inMemoryCache.has(key) && this.inMemoryCache.size >= MAX_IN_MEMORY_CACHE_ENTRIES) {
      const oldestKey = this.inMemoryCache.keys().next().value;
      if (oldestKey) this.inMemoryCache.delete(oldestKey);
    }
    this.inMemoryCache.set(key, {
      data,
      expiresAt: now + CACHE_TTL_SECONDS * 1000,
    });
  }

  /**
   * Xóa bộ nhớ đệm nhận định của Provider khi có phản hồi tiêu cực (dùng SCAN thay KEYS để không block Redis)
   */
  private async invalidateProviderCache(providerId: string): Promise<void> {
    try {
      if (this.redisClient && this.redisClient.status === 'ready') {
        const pattern = `sh:insight:*:${providerId}:*`;
        let cursor = '0';
        do {
          const [nextCursor, keys] = await this.redisClient.scan(
            cursor,
            'MATCH',
            pattern,
            'COUNT',
            100,
          );
          cursor = nextCursor;
          if (keys.length > 0) {
            await this.redisClient.del(...keys);
          }
        } while (cursor !== '0');
      }
      for (const key of this.inMemoryCache.keys()) {
        if (key.includes(`:${providerId}:`)) {
          this.inMemoryCache.delete(key);
        }
      }
      this.logger.debug(
        `[AI_CACHE_INVALIDATED] Cleared cached insights for provider: ${providerId} upon negative feedback`,
      );
    } catch (err: any) {
      this.logger.warn(`Failed to invalidate insight cache on feedback: ${err.message}`);
    }
  }

  async onModuleDestroy() {
    this.isDestroyed = true;
    if (this.redisClient) {
      try {
        if (this.redisClient.status === 'ready') {
          await this.redisClient.quit();
        } else {
          this.redisClient.disconnect(false);
        }
      } catch {
        this.redisClient.disconnect(false);
      }
    }
  }
}
