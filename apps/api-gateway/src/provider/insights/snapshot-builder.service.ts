import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import * as crypto from 'crypto';
import {
  CatalogPatterns,
  ProviderBillingPatterns,
  ProviderContractPatterns,
} from '@app/common';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { classifyProviderRooms } from '../provider-analytics.helper';
import { ProviderInsightSnapshot } from './dto/provider-insight.dto';

@Injectable()
export class SnapshotBuilderService {
  private readonly logger = new Logger(SnapshotBuilderService.name);

  constructor(
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Inject('CATALOG_SERVICE') private readonly catalogClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
  ) {}

  /**
   * Thu thập facts từ Billing, Contract, Catalog qua RPC, khử định danh PII và tạo SHA-256 hash
   */
  async buildSnapshot(
    providerId: string,
    period?: string,
    propertyId?: string,
    serviceId?: string,
    actorId?: string,
  ): Promise<ProviderInsightSnapshot> {
    const currentPeriod = period || this.getCurrentPeriod();

    const [
      invoiceStatsResult,
      revenueGrowthResult,
      contractStatsResult,
      expiringContractsResult,
      violationCountResult,
      pendingViolationCountResult,
      providerComplaintsCountResult,
      roomsCountResult,
      roomsListResult,
      meterStatsResult,
      statusDistributionResult,
      violationsListResult,
    ] = await Promise.allSettled([
      this.proxy.send(
        this.billingClient,
        { cmd: ProviderBillingPatterns.INVOICES_DASHBOARD_STATS },
        { providerId, period: currentPeriod },
      ),
      this.proxy.send(
        this.billingClient,
        { cmd: ProviderBillingPatterns.INVOICES_REVENUE_GROWTH },
        { providerId },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.DASHBOARD_STATS },
        { providerId },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.EXPIRING },
        { providerId },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
        { providerId, status: 'REPORTED', ...(actorId ? { actorId } : {}) },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
        { providerId, status: 'REPORTED', type: 'REPORTED_BY_ME', ...(actorId ? { actorId } : {}) },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
        { providerId, status: 'REPORTED', type: 'REPORTED_AGAINST_ME', ...(actorId ? { actorId } : {}) },
      ),
      this.proxy.send(
        this.catalogClient,
        { cmd: CatalogPatterns.ROOMS_COUNT_BY_PROVIDER },
        { providerId },
      ),
      this.proxy.send(
        this.catalogClient,
        { cmd: CatalogPatterns.ROOMS_FIND_BY_PROVIDER },
        { providerId },
      ),
      this.proxy.send(
        this.billingClient,
        { cmd: ProviderBillingPatterns.METERS_DASHBOARD_STATS },
        { providerId },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.STATUS_DISTRIBUTION },
        { providerId },
      ),
      this.proxy.send(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_FIND },
        { providerId, status: 'REPORTED', ...(actorId ? { actorId } : {}) },
      ),
    ]);

    // 1. Facts Doanh thu
    const invoiceStats =
      invoiceStatsResult.status === 'fulfilled' && invoiceStatsResult.value
        ? invoiceStatsResult.value
        : { monthlyRevenue: 0, unpaidRevenue: 0 };

    const revenueGrowth =
      revenueGrowthResult.status === 'fulfilled' && Array.isArray(revenueGrowthResult.value)
        ? revenueGrowthResult.value
        : [];

    const currentRevenue = Number(invoiceStats.monthlyRevenue || 0);
    const unpaidRevenue = Number(invoiceStats.unpaidRevenue || 0);

    // Tính toán previous month từ chuỗi revenueGrowth nếu có (đồng bộ 100% với công thức growthRate trên dashboard)
    let previousRevenue = 0;
    let growthCurrentRevenue = currentRevenue;

    if (revenueGrowth.length >= 2) {
      // Phần tử cuối cùng là tháng hiện tại trong biểu đồ 6 tháng
      // Phần tử áp chót là tháng trước
      const lastGrowth = Number(revenueGrowth[revenueGrowth.length - 1]?.total || 0);
      if (lastGrowth > 0) {
        growthCurrentRevenue = lastGrowth;
      }
      previousRevenue = Number(revenueGrowth[revenueGrowth.length - 2]?.total || 0);
    } else if (revenueGrowth.length === 1) {
      previousRevenue = Number(revenueGrowth[0]?.total || 0);
    }

    const deltaAmount = growthCurrentRevenue - previousRevenue;
    const deltaPercent =
      previousRevenue > 0
        ? Number(((deltaAmount / previousRevenue) * 100).toFixed(2))
        : growthCurrentRevenue > 0
        ? 100
        : 0;

    // 2. Facts Hợp đồng & Vi phạm
    const contractStats =
      contractStatsResult.status === 'fulfilled' && contractStatsResult.value
        ? contractStatsResult.value
        : { activeContracts: 0, pendingRequests: 0 };

    const expiringRaw =
      expiringContractsResult.status === 'fulfilled' &&
      Array.isArray(expiringContractsResult.value)
        ? expiringContractsResult.value
        : [];

    const rawViolations =
      violationsListResult.status === 'fulfilled' && Array.isArray(violationsListResult.value)
        ? violationsListResult.value
        : [];

    // Trích xuất danh sách vi phạm gần nhất (khử sạch PII tên/CCCD/SĐT, chỉ giữ mã phòng & loại vi phạm)
    const recentViolations = rawViolations.slice(0, 5).map((v: any) => ({
      id: v.id ? String(v.id) : undefined,
      contractId: v.contractId ? String(v.contractId) : undefined,
      contractNumber: v.contractNumber ? String(v.contractNumber) : undefined,
      roomName: v.roomName || v.room?.name ? String(v.roomName || v.room?.name) : undefined,
      violationType: String(v.violationType || 'OTHER'),
      description: String(v.description || '').slice(0, 300),
      canProcess: Boolean(v.canProviderProcess ?? (v.reportView === 'REPORTED_BY_ME')),
      reportView: v.reportView ? String(v.reportView) : undefined,
    }));

    // Chỉ trích xuất Object Reference (Mã căn hộ, mã hợp đồng); KHÔNG lấy tên cá nhân/CCCD/SĐT
    const topExpiring = expiringRaw.slice(0, 5).map((c: any) => {
      // Tính toán ngày còn lại từ daysUntilExpiration hoặc endDate nếu có
      let daysUntil: number | undefined;
      if (c.daysUntilExpiration !== undefined && c.daysUntilExpiration !== null) {
        const parsed = Number(c.daysUntilExpiration);
        if (Number.isFinite(parsed)) {
          daysUntil = Math.max(0, parsed);
        }
      }
      if (daysUntil === undefined && c.endDate) {
        const diffMs = new Date(c.endDate).getTime() - Date.now();
        if (!isNaN(diffMs)) {
          daysUntil = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
        }
      }
      if (daysUntil === undefined || !Number.isFinite(daysUntil)) {
        daysUntil = 30; // fallback mặc định 30 ngày nếu thiếu dữ liệu
      }

      const cId = String(c.id || c.contractId || c.contractNumber || '');
      const cNum = c.contractNumber ? String(c.contractNumber) : undefined;

      // Tìm kiếm tương quan: Căn hộ/hợp đồng này có vi phạm chưa xử lý hay không?
      const matchedViolation = recentViolations.find(
        (v) => (v.contractId && v.contractId === cId) || (v.contractNumber && cNum && v.contractNumber === cNum),
      );

      return {
        contractId: cId,
        contractNumber: cNum,
        roomName: c.roomName || c.room?.name ? String(c.roomName || c.room?.name) : 'Căn hộ',
        propertyName: c.propertyName || c.property?.name ? String(c.propertyName || c.property?.name) : undefined,
        daysUntilExpiration: daysUntil,
        hasViolation: Boolean(matchedViolation),
        violationType: matchedViolation?.violationType,
        violationDescription: matchedViolation?.description,
      };
    });

    const violationCount =
      violationCountResult.status === 'fulfilled'
        ? Number(violationCountResult.value || 0)
        : 0;

    const pendingViolationCount =
      pendingViolationCountResult.status === 'fulfilled'
        ? Number(pendingViolationCountResult.value || 0)
        : violationCount;

    const providerComplaintsCount =
      providerComplaintsCountResult.status === 'fulfilled'
        ? Number(providerComplaintsCountResult.value || 0)
        : Math.max(0, violationCount - pendingViolationCount);

    // 3. Facts Phòng / Công suất (đồng bộ logic ACTIVE hierarchy + loại RESERVED/MAINTENANCE/INACTIVE)
    const activeContracts = Number(contractStats.activeContracts || 0);
    const catalogRooms =
      roomsListResult.status === 'fulfilled' && Array.isArray(roomsListResult.value)
        ? roomsListResult.value
        : null;

    let totalRooms =
      roomsCountResult.status === 'fulfilled'
        ? Number(roomsCountResult.value || 0)
        : 0;
    let occupiedRooms = Math.min(activeContracts, totalRooms);
    let reservedRooms = 0;
    let vacantRooms = Math.max(0, totalRooms - occupiedRooms);
    let unavailableRooms = 0;
    let occupancyRate =
      totalRooms > 0 ? Number(((occupiedRooms / totalRooms) * 100).toFixed(1)) : 0;

    if (catalogRooms && catalogRooms.length > 0) {
      const roomIds = catalogRooms.map((r: any) => r.id).filter(Boolean);
      const roomContracts =
        roomIds.length > 0
          ? await this.proxy
              .send<any[]>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS },
                { providerId, roomIds, includePending: true },
              )
              .catch(() => [])
          : [];

      const breakdown = classifyProviderRooms(catalogRooms, roomContracts, {
        propertyId,
      });
      totalRooms = breakdown.totalRooms;
      occupiedRooms = breakdown.occupiedRooms;
      reservedRooms = breakdown.reservedRooms;
      vacantRooms = breakdown.vacantRooms;
      unavailableRooms = breakdown.unavailableRooms;
      occupancyRate = breakdown.occupancyRate;
    }

    // 4. Facts Đồng hồ đo (Meters)
    const meterStats =
      meterStatsResult.status === 'fulfilled' && meterStatsResult.value
        ? meterStatsResult.value
        : { totalMeters: 0, recordedMeters: 0 };

    const churnPercent =
      statusDistributionResult.status === 'fulfilled' && statusDistributionResult.value
        ? Number(statusDistributionResult.value.churn || 0)
        : 0;

    // Tạo payload số học để băm SHA-256
    const snapshotCore = {
      providerId,
      providerType: (totalRooms > 0 ? 'PROPERTY_MANAGER' : 'EXTERNAL_SERVICE') as
        | 'PROPERTY_MANAGER'
        | 'EXTERNAL_SERVICE',
      period: currentPeriod,
      propertyId,
      serviceId,
      revenue: {
        currentMonth: currentRevenue,
        previousMonth: previousRevenue,
        deltaAmount,
        deltaPercent,
        paidAmount: Math.max(0, currentRevenue - unpaidRevenue),
        unpaidAmount: unpaidRevenue,
        trend6Months: revenueGrowth,
        status: (invoiceStatsResult.status === 'fulfilled' ? 'COMPLETE' : 'PARTIAL') as
          | 'COMPLETE'
          | 'PARTIAL'
          | 'STALE',
      },
      contracts: {
        activeContracts,
        pendingRequests: Number(contractStats.pendingRequests || 0),
        expiringCount: expiringRaw.length,
        violationCount,
        pendingViolationCount,
        churnPercent,
        topExpiring,
      },
      occupancy: {
        totalRooms,
        occupiedRooms,
        reservedRooms,
        vacantRooms,
        unavailableRooms,
        occupancyRate,
      },
      violations: {
        reportedCount: violationCount,
        pendingCount: pendingViolationCount,
        customerViolationsCount: pendingViolationCount,
        providerComplaintsCount,
        recentViolations,
      },
      meters: {
        totalMeters: Number(meterStats.totalMeters || 0),
        recordedMeters: Number(meterStats.recordedMeters || 0),
      },
    };

    const snapshotHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(snapshotCore))
      .digest('hex');

    this.logger.debug(
      `[SNAPSHOT_BUILT] Provider: ${providerId} (${snapshotCore.providerType}), Period: ${currentPeriod}, Hash: ${snapshotHash.substring(0, 12)}, Rev: ${currentRevenue} VNĐ (delta: ${deltaPercent}%), Unpaid: ${unpaidRevenue} VNĐ, Rooms: ${occupiedRooms}/${totalRooms} (${occupancyRate}%), Expiring: ${expiringRaw.length}, Violations: ${pendingViolationCount}/${violationCount}`,
    );

    return {
      ...snapshotCore,
      generatedAt: new Date().toISOString(),
      snapshotHash,
    };
  }

  private getCurrentPeriod(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  }
}
