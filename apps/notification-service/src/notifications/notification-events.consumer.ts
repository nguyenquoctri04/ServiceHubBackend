import { Controller, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy, EventPattern, Payload } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import {
  BillingEventPatterns,
  canonicalJson,
  ComplianceEventPatterns,
  ContractEventPatterns,
  EventEnvelope,
  normalizeEventEnvelope,
  InboxService,
  MeteringEventPatterns,
  ProviderIdentityPatterns,
  SecureRpcService,
  SecurityEventPatterns,
  ServiceEventSources,
  ServicesEventPatterns,
  TriggerEventPatterns,
  ViolationEventPatterns,
} from '@app/common';
import { NotificationChannel, NotificationKind, NotificationStatus, Prisma } from '@prisma/client-notification';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationProjectionService } from '../projections/notification-projection.service';
import {
  NOTIFICATION_AGGREGATE_TYPES,
  NOTIFICATION_CONSUMERS,
  NOTIFICATION_LEASED_PAYLOAD_KIND,
  NOTIFICATION_MESSAGE_SOURCES,
  normalizeNotificationInboxUuid,
} from './notification-consumer.constants';
import { NotificationsGateway } from './notifications.gateway';

type RecipientRole = 'PROVIDER' | 'CUSTOMER';

interface EventTemplateSpec {
  recipients: RecipientRole[];
  entityType: string;
  title: string;
  buildContent: (payload: Record<string, any>) => string;
}

const PII_SENSITIVE_KEYS = new Set([
  'documentnumber',
  'cccd',
  'cmnd',
  'taxcode',
  'frontimageurl',
  'backimageurl',
  'selfieimageurl',
  'ocrrawdata',
  'accountnumber',
  'bankaccount',
  'token',
  'password',
  'passwordhash',
  'secret',
  'signature',
  'eventsignature',
  'email',
  'phone',
]);

const PROVIDER_CACHE_TTL_MS = 5 * 60 * 1000;
const PROVIDER_CACHE_MAX_SIZE = 500;

export function sanitizeNotificationPayload(raw: any): Record<string, any> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, any> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (PII_SENSITIVE_KEYS.has(key.toLowerCase())) {
      continue;
    }
    if (val !== undefined && (typeof val !== 'object' || val === null)) {
      out[key] = val;
    }
  }
  return out;
}

const formatVnd = (val: unknown): string => {
  const num = Number(val);
  return Number.isFinite(num) ? `${num.toLocaleString('vi-VN')} đ` : '0 đ';
};

export const NOTIFICATION_EVENT_SPECS: Record<string, EventTemplateSpec> = {
  [ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED]: {
    recipients: ['PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Có yêu cầu đăng ký dịch vụ mới',
    buildContent: (p) => `Khách hàng đã gửi yêu cầu đăng ký dịch vụ ${p.serviceName || ''} (hợp đồng ${p.contractNumber || ''}). Vui lòng xem và xử lý yêu cầu.`,
  },
  [ContractEventPatterns.SENT_FOR_SIGNING]: {
    recipients: ['CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Hợp đồng mới chờ ký số',
    buildContent: (p) => `Bạn có hợp đồng ${p.contractNumber || ''} đang chờ ký xác nhận trên hệ thống.`,
  },
  [ContractEventPatterns.SIGN_REMINDER]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Nhắc nhở ký số hợp đồng',
    buildContent: (p) => `Hợp đồng ${p.contractNumber || ''} đã chờ ký hơn 48 giờ. Vui lòng hoàn tất ký số trước khi hết hạn.`,
  },
  [ContractEventPatterns.SIGNED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Hợp đồng đã hoàn tất ký số',
    buildContent: (p) => `Hợp đồng ${p.contractNumber || ''} đã được hai bên hoàn tất ký số xác nhận.`,
  },
  [ContractEventPatterns.ACTIVATED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Hợp đồng đã kích hoạt hiệu lực',
    buildContent: (p) => `Hợp đồng ${p.contractNumber || ''} đã chính thức có hiệu lực.`,
  },
  [ContractEventPatterns.CANCELLED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Hợp đồng đã bị hủy',
    buildContent: (p) => p.reason ? `Hợp đồng ${p.contractNumber || ''} đã bị hủy: ${p.reason}` : `Hợp đồng ${p.contractNumber || ''} đã chuyển sang trạng thái hủy.`,
  },
  [ContractEventPatterns.TERMINATED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Hợp đồng đã chấm dứt',
    buildContent: (p) => p.reason ? `Hợp đồng ${p.contractNumber || ''} đã chấm dứt: ${p.reason}` : `Hợp đồng ${p.contractNumber || ''} đã chấm dứt hiệu lực.`,
  },
  [ContractEventPatterns.DEPOSIT_CHECK_REMINDER]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Đôn đốc thanh toán tiền cọc giữ chỗ',
    buildContent: (p) => `Hợp đồng ${p.contractNumber || ''} đang chờ nộp tiền cọc giữ chỗ. Vui lòng hoàn tất đúng hạn.`,
  },
  [ContractEventPatterns.CHECKIN_CONFIRMED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Đã xác nhận biên bản bàn giao nhận phòng',
    buildContent: (p) => p.message || `Biên bản bàn giao hợp đồng ${p.contractNumber || ''} đã được tự động xác nhận sau 48h.`,
  },
  [ContractEventPatterns.EXPIRY_NOTICE_30D]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Thông báo hợp đồng sắp hết hạn (30 ngày)',
    buildContent: (p) => p.message || `Hợp đồng ${p.contractNumber || ''} sẽ kết thúc trong vòng 30 ngày tới.`,
  },
  [ContractEventPatterns.EXPIRY_NOTICE_7D]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Nhắc lịch bàn giao / kiểm kê trước 7 ngày',
    buildContent: (p) => p.message || `Hợp đồng ${p.contractNumber || ''} còn 7 ngày trước ngày kết thúc.`,
  },
  [ContractEventPatterns.EXPIRED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Hợp đồng đã hết hạn',
    buildContent: (p) => `Hợp đồng ${p.contractNumber || ''} đã chuyển sang trạng thái hết hạn.`,
  },
  [ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Đã đóng thời hạn lập biên bản hậu kiểm 30 ngày',
    buildContent: (p) => p.message || `Đã qua 30 ngày hậu kiểm hợp đồng ${p.contractNumber || ''}.`,
  },
  [ContractEventPatterns.DEPOSIT_REFUND_DUE]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Nhắc & mở khóa hoàn trả tiền cọc',
    buildContent: (p) => p.message || `Hợp đồng ${p.contractNumber || ''} đã đến hạn hoàn trả tiền cọc.`,
  },
  [ContractEventPatterns.RENEWAL_APPROVED]: {
    recipients: ['CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Yêu cầu gia hạn hợp đồng đã được phê duyệt',
    buildContent: (p) =>
      p.initiatedBy === 'PROVIDER'
        ? `Nhà cung cấp đã khởi tạo hợp đồng gia hạn ${p.newContractNumber || ''} từ hợp đồng ${p.contractNumber || ''}.`
        : `Yêu cầu gia hạn hợp đồng ${p.contractNumber || ''} đã được phê duyệt. Hợp đồng gia hạn ${p.newContractNumber || ''} đang được hoàn thiện.`,
  },
  [ContractEventPatterns.RENEWAL_REJECTED]: {
    recipients: ['CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Yêu cầu gia hạn hợp đồng bị từ chối',
    buildContent: (p) =>
      `Yêu cầu gia hạn hợp đồng ${p.contractNumber || ''} đã bị từ chối.${p.decisionNote ? ` Lý do: ${p.decisionNote}` : ''}`,
  },
  [BillingEventPatterns.INVOICE_ISSUED]: {
    recipients: ['CUSTOMER'],
    entityType: 'INVOICE',
    title: 'Hóa đơn mới cần thanh toán',
    buildContent: (p) => `Hóa đơn ${p.invoiceNumber || ''} trị giá ${formatVnd(p.totalAmount)} đã phát hành.`,
  },
  [BillingEventPatterns.INVOICE_CANCELLED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'INVOICE',
    title: 'Hóa đơn đã được hủy',
    buildContent: (p) => `Hóa đơn ${p.invoiceNumber || ''} đã chuyển sang trạng thái hủy${p.voidReason ? `: ${p.voidReason}` : '.'}`,
  },
  [BillingEventPatterns.PAYMENT_REMIND]: {
    recipients: ['CUSTOMER'],
    entityType: 'INVOICE',
    title: 'Nhắc thanh toán hóa đơn sắp đến hạn',
    buildContent: (p) => p.message || `Hóa đơn trị giá ${formatVnd(p.totalAmount)} sắp tới hạn thanh toán.`,
  },
  [BillingEventPatterns.INVOICE_PAID]: {
    recipients: ['PROVIDER'],
    entityType: 'INVOICE',
    title: 'Thanh toán hóa đơn thành công',
    buildContent: (p) => `Hóa đơn ${p.invoiceNumber || ''} (${formatVnd(p.amount ?? p.totalAmount)}) đã thanh toán thành công.`,
  },
  [BillingEventPatterns.PAYMENT_RECEIVED]: {
    recipients: ['CUSTOMER'],
    entityType: 'INVOICE',
    title: 'Thanh toán hóa đơn thành công',
    buildContent: (p) => `Bạn đã thanh toán thành công hóa đơn ${p.invoiceNumber || ''} với số tiền ${formatVnd(p.amount)}.`,
  },
  [BillingEventPatterns.INVOICE_MARKED_OVERDUE]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'INVOICE',
    title: 'Cảnh báo hóa đơn quá hạn thanh toán',
    buildContent: (p) => `Hóa đơn ${p.invoiceNumber || ''} (${formatVnd(p.total)}) đã quá hạn thanh toán.`,
  },
  [BillingEventPatterns.CURE_PERIOD_ACTIVATED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'INVOICE',
    title: 'Kích hoạt thời hạn khắc phục nợ cước (Cure Period)',
    buildContent: (p) => p.message || `Hóa đơn thuộc hợp đồng ${p.contractNumber || ''} đã vào thời hạn khắc phục 10 ngày.`,
  },
  [BillingEventPatterns.FINE_INVOICE_CREATED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'INVOICE',
    title: 'Phát sinh hóa đơn xử phạt vi phạm',
    buildContent: (p) => `Hóa đơn phạt ${p.invoiceNumber || ''} trị giá ${formatVnd(p.total)} đã được tạo.`,
  },
  [BillingEventPatterns.REFUND_REQUESTED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'INVOICE',
    title: 'Yêu cầu hoàn tiền tự động',
    buildContent: (p) => `Yêu cầu hoàn tiền hóa đơn cho hợp đồng ${p.contractId || ''} do kích hoạt không thành công.`,
  },
  [MeteringEventPatterns.WINDOW_OPENED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Mở kỳ chốt chỉ số điện nước',
    buildContent: (p) => p.message || `Đã mở kỳ chốt chỉ số công tơ ${p.periodMonth || ''} cho hợp đồng ${p.contractNumber || ''}.`,
  },
  [MeteringEventPatterns.SPIKE_ALERT]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Cảnh báo tiêu thụ điện nước tăng đột biến',
    buildContent: (p) => p.message || `Sản lượng tiêu thụ trên hợp đồng ${p.contractNumber || ''} tăng vọt bất thường. Vui lòng kiểm tra lại đồng hồ.`,
  },
  [MeteringEventPatterns.OVERDUE_READING]: {
    recipients: ['PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Quá hạn ghi chỉ số điện nước',
    buildContent: (p) => p.message || `Hợp đồng ${p.contractNumber || ''} đã trễ hạn ghi chỉ số công tơ ${p.overdueDays || 3} ngày.`,
  },
  [ServicesEventPatterns.APPOINTMENT_REMIND]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'CONTRACT',
    title: 'Nhắc lịch hẹn dịch vụ sắp diễn ra',
    buildContent: (p) => p.message || `Dịch vụ thuộc hợp đồng ${p.contractNumber || ''} sắp đến giờ thực hiện.`,
  },
  [ContractEventPatterns.SERVICE_AUTO_ACCEPTED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Nghiệm thu dịch vụ tự động hoàn tất',
    buildContent: (p) => p.message || `Dịch vụ trên hợp đồng ${p.contractNumber || ''} đã tự động nghiệm thu sau thời hạn phản hồi.`,
  },
  [ContractEventPatterns.WARRANTY_EXPIRED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Kết thúc thời hạn bảo hành dịch vụ',
    buildContent: (p) => p.message || `Thời hạn bảo hành của hợp đồng ${p.contractNumber || ''} đã kết thúc.`,
  },
  [ContractEventPatterns.CHANGE_ORDER_CANCELLED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'CONTRACT',
    title: 'Báo giá phát sinh đã tự hủy do quá 24h',
    buildContent: (p) => p.message || `Báo giá phát sinh trên hợp đồng ${p.contractNumber || ''} đã tự động hủy sau 24h.`,
  },
  [TriggerEventPatterns.AWAITING_APPROVAL]: {
    recipients: ['PROVIDER'],
    entityType: 'VIOLATION',
    title: 'Có đề xuất chế tài / cảnh báo cần con người phê duyệt',
    buildContent: (p) =>
      p.humanGateType === 'ADMIN_SECURITY_UNLOCK'
        ? `[Cảnh báo an ninh] Phát hiện bất thường toàn vẹn PDF hợp đồng (${p.triggerCode}). Hệ thống đã đóng băng hợp đồng chờ Admin thẩm tra.`
        : `Hệ thống vừa ghi nhận sự kiện ${p.triggerCode || ''} cần xem xét và duyệt xử lý trên dashboard.`,
  },
  [ContractEventPatterns.VIOLATION_CASE_CREATED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'VIOLATION',
    title: 'Hồ sơ vi phạm hợp đồng mới được tạo',
    buildContent: (p) => `Hồ sơ vi phạm tự động trên hợp đồng ${p.contractNumber || ''} đã được lập (thời hạn khắc phục ${p.curePeriodDays || 3} ngày).`,
  },
  [ContractEventPatterns.PENALTY_ENFORCED]: {
    recipients: ['CUSTOMER', 'PROVIDER'],
    entityType: 'VIOLATION',
    title: 'Quyết định xử phạt chính thức có hiệu lực',
    buildContent: (p) => p.message || `Đã hết thời hạn 7 ngày khiếu nại cho hợp đồng ${p.contractNumber || ''}.`,
  },
  [ContractEventPatterns.RESTRICTION_LIFTED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'VIOLATION',
    title: 'Đã tự động giải tỏa lệnh hạn chế',
    buildContent: (p) => p.message || 'Lệnh hạn chế đã hết hiệu lực và được gỡ bỏ tự động.',
  },
  [ContractEventPatterns.APPEAL_REMEDIED]: {
    recipients: ['PROVIDER', 'CUSTOMER'],
    entityType: 'VIOLATION',
    title: 'Đơn khiếu nại vi phạm đã được chấp thuận khắc phục',
    buildContent: (p) => p.message || `Khiếu nại vi phạm trên hợp đồng ${p.contractNumber || ''} đã được xử lý hoàn tất.`,
  },
  [ComplianceEventPatterns.DOCUMENT_EXPIRING]: {
    recipients: ['PROVIDER'],
    entityType: 'COMPLIANCE',
    title: 'Cảnh báo giấy tờ pháp lý sắp hết hạn',
    buildContent: (p) => p.message || `Giấy tờ ${p.documentName || p.documentType || ''} sẽ hết hạn sau ${p.daysRemaining ?? 30} ngày.`,
  },
  [ComplianceEventPatterns.PROVIDER_LOCKED]: {
    recipients: ['PROVIDER'],
    entityType: 'COMPLIANCE',
    title: 'Cảnh báo khóa quyền do giấy tờ pháp lý hết hạn',
    buildContent: (p) => p.message || `Giấy tờ ${p.documentName || p.documentType || ''} đã hết hạn. Vui lòng cập nhật và chờ Admin xét duyệt.`,
  },
  [ComplianceEventPatterns.PII_PURGE_BLOCKED]: {
    recipients: ['PROVIDER'],
    entityType: 'COMPLIANCE',
    title: 'Tạm hoãn xóa PII do đang có Legal Hold',
    buildContent: (p) => p.message || `Lệnh xóa dữ liệu định danh hợp đồng ${p.contractNumber || ''} đã bị chặn để bảo lưu chứng cứ.`,
  },
  [ComplianceEventPatterns.PII_PURGED]: {
    recipients: ['PROVIDER'],
    entityType: 'COMPLIANCE',
    title: 'Hoàn tất ẩn danh hóa dữ liệu định danh sau 12 tháng',
    buildContent: (p) => p.message || `Đã hoàn tất tẩy xóa PII theo NĐ 13/2023 cho hợp đồng ${p.contractNumber || ''}.`,
  },
  [SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED]: {
    recipients: ['PROVIDER'],
    entityType: 'SECURITY',
    title: 'CẢNH BÁO AN NINH: Sai lệch chữ ký PDF hợp đồng',
    buildContent: (p) => p.message || `Hợp đồng ${p.contractNumber || ''} có sai lệch SHA-256 và đã bị đóng băng khẩn cấp để Admin kiểm tra.`,
  },
};

export const NOTIFICATION_DOMAIN_EVENT_CONSUMER = NOTIFICATION_CONSUMERS.DOMAIN_EVENT;

@Injectable()
export class NotificationEventsService {
  private readonly logger = new Logger(NotificationEventsService.name);
  private readonly providerIdentityCache = new Map<string, { identityId: string; expiresAt: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
    private readonly secureRpc: SecureRpcService,
    @Inject('IDENTITY_SERVICE') private readonly identityClient: ClientProxy,
    @Optional() private readonly gateway?: NotificationsGateway,
    @Optional() private readonly projectionService?: NotificationProjectionService,
  ) {}

  private async resolveProviderIdentityId(providerId: string): Promise<string> {
    const now = Date.now();
    const cached = this.providerIdentityCache.get(providerId);
    if (cached && cached.expiresAt > now) {
      return cached.identityId;
    }

    if (this.projectionService && (await this.projectionService.isProjectionReady())) {
      const fromProjection = await this.projectionService.getIdentityIdByProviderIdFromProjection(
        providerId,
      );
      if (fromProjection) {
        this.providerIdentityCache.set(providerId, {
          identityId: fromProjection,
          expiresAt: now + PROVIDER_CACHE_TTL_MS,
        });
        return fromProjection;
      }
    }

    try {
      const profile = await this.secureRpc.send<{ identityId?: string }>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.GET_BY_ID },
        providerId,
        3000,
      );
      const resolved = profile?.identityId || providerId;
      if (this.providerIdentityCache.size >= PROVIDER_CACHE_MAX_SIZE) {
        const oldestKey = this.providerIdentityCache.keys().next().value;
        if (oldestKey) this.providerIdentityCache.delete(oldestKey);
      }
      this.providerIdentityCache.set(providerId, {
        identityId: resolved,
        expiresAt: now + PROVIDER_CACHE_TTL_MS,
      });
      return resolved;
    } catch {
      return providerId;
    }
  }

  private async resolveRecipients(
    spec: EventTemplateSpec,
    payload: Record<string, any>,
  ): Promise<string[]> {
    const userIds = new Set<string>();
    if (spec.recipients.includes('CUSTOMER') && typeof payload.customerId === 'string' && payload.customerId) {
      userIds.add(payload.customerId);
    }
    if (spec.recipients.includes('PROVIDER') && typeof payload.providerId === 'string' && payload.providerId) {
      const resolved = await this.resolveProviderIdentityId(payload.providerId);
      if (resolved) userIds.add(resolved);
    }
    if (Array.isArray(payload.recipientUserIds)) {
      for (const uid of payload.recipientUserIds) {
        if (typeof uid === 'string' && uid) userIds.add(uid);
      }
    }
    return Array.from(userIds);
  }

  async executeDomainEventDelivery(rawEnvelope: EventEnvelope<any>): Promise<number> {
    const envelope = normalizeEventEnvelope<any>(rawEnvelope);
    const eventType = envelope?.eventType || (envelope as any)?.type;
    if (!eventType) return 0;
    const spec = NOTIFICATION_EVENT_SPECS[eventType];
    if (!spec) return 0;

    const rawPayload = envelope.payload !== undefined ? envelope.payload : (envelope as any)?.data;
    const payload = sanitizeNotificationPayload(rawPayload);
    const recipients = await this.resolveRecipients(spec, payload);
    const content = spec.buildContent(payload);
    const entityId =
      String(payload.contractId || payload.invoiceId || payload.violationCaseId || envelope.aggregateId || '');

    const createRows = async (tx: any) => {
      const createdList: Array<{ userId: string; record: any }> = [];
      for (const userId of recipients) {
        const record = await tx.notification.create({
          data: {
            userId,
            kind: NotificationKind.EVENT,
            eventType,
            entityType: spec.entityType,
            entityId: entityId || null,
            payload: payload as Prisma.InputJsonValue,
            title: spec.title,
            content,
            channel: NotificationChannel.IN_APP,
            status: NotificationStatus.SENT,
            sendAt: new Date(),
          },
        });
        createdList.push({ userId, record });
      }
      return createdList;
    };

    // Persist multi-recipient notifications atomically before emitting WS events
    // so partial DB failure on retry cannot duplicate rows for earlier recipients.
    const createdNotifications = await (typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(createRows)
      : createRows(this.prisma));

    for (const { userId, record } of createdNotifications) {
      try {
        this.gateway?.emitNewNotification(userId, record);
        const unreadCount = await this.prisma.notification.count({
          where: { userId, status: { not: NotificationStatus.READ } },
        });
        this.gateway?.emitUnreadCount(userId, unreadCount);
      } catch (socketErr: any) {
        this.logger.warn(`Socket emit failed for user ${userId}: ${socketErr?.message || socketErr}`);
      }
    }

    return recipients.length;
  }

  async handleDomainEvent(rawEnvelope: EventEnvelope<any>): Promise<void> {
    const envelope = normalizeEventEnvelope<any>(rawEnvelope);
    if (process.env.NOTIFICATION_OUTBOX_CONSUMER_ENABLED === 'false') {
      return;
    }

    const eventType = envelope?.eventType || (envelope as any)?.type;
    const eventId = envelope?.id;
    if (!eventType || !eventId) return;

    const spec = NOTIFICATION_EVENT_SPECS[eventType];
    if (!spec) return;

    const consumerName = NOTIFICATION_DOMAIN_EVENT_CONSUMER;

    // Model B (Leased Processing) in PostgreSQL runtime: durable handoff in 1 short TX -> ACK RMQ immediately
    if (
      typeof (this.prisma as any).$queryRaw === 'function' &&
      typeof (this.inboxService as any).acceptLeased === 'function'
    ) {
      const rawPayload = envelope.payload !== undefined ? envelope.payload : (envelope as any)?.data ?? {};
      const payloadHash = createHash('sha256').update(canonicalJson(rawPayload)).digest('hex');
      const rawAggId =
        envelope.aggregateId ||
        (envelope as any)?.aggregateid ||
        rawPayload?.contractId ||
        rawPayload?.invoiceId ||
        eventId;
      const aggregateId = normalizeNotificationInboxUuid(rawAggId);
      const acceptFn = async (tx: any) =>
        this.inboxService.acceptLeased(tx, {
          consumerName,
          source: envelope.source || NOTIFICATION_MESSAGE_SOURCES.BROKER,
          messageId: eventId,
          messageKind: 'EVENT',
          messageType: eventType,
          payloadHash,
          aggregateType:
            envelope.aggregateType ||
            (envelope as any)?.aggregatetype ||
            spec.entityType ||
            NOTIFICATION_AGGREGATE_TYPES.NOTIFICATION,
          aggregateId,
          streamName: envelope.streamName ?? (envelope as any)?.streamname ?? null,
          streamSequence:
            envelope.streamSequence !== undefined && envelope.streamSequence !== null
              ? BigInt(envelope.streamSequence)
              : null,
          durableRef: String(rawPayload?.contractId || rawPayload?.invoiceId || rawPayload?.violationCaseId || aggregateId),
          payload: {
            kind: NOTIFICATION_LEASED_PAYLOAD_KIND.DOMAIN_EVENT,
            envelope: {
              ...envelope,
              eventType,
              payload: rawPayload,
            },
          },
        });

      await (typeof (this.prisma as any).$transaction === 'function'
        ? (this.prisma as any).$transaction(acceptFn)
        : acceptFn(this.prisma));
      return;
    }

    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId,
      eventType,
      producer: envelope.source || ServiceEventSources.BROKER,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      await this.executeDomainEventDelivery(envelope);
      await this.inboxService.markProcessed(this.prisma, consumerName, eventId);
    } catch (err: any) {
      this.logger.error(`[NotificationEventsService] Lỗi xử lý ${eventType} (${eventId}): ${err?.message || err}`);
      await this.inboxService.markFailed(this.prisma, consumerName, eventId).catch(() => undefined);
      throw err;
    }
  }
}

@Controller()
export class NotificationEventsController {
  constructor(private readonly eventsService: NotificationEventsService) {}

  @EventPattern(ContractEventPatterns.SENT_FOR_SIGNING)
  onSentForSigning(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED)
  onServiceRegistrationRequested(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.SIGN_REMINDER)
  onSignReminder(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.ACTIVATED)
  onActivated(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.SIGNED)
  onSigned(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.CANCELLED)
  onCancelled(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.TERMINATED)
  onTerminated(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.DEPOSIT_CHECK_REMINDER)
  onDepositCheck(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.CHECKIN_CONFIRMED)
  onCheckinConfirmed(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.EXPIRY_NOTICE_30D)
  onExpiry30d(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.EXPIRY_NOTICE_7D)
  onExpiry7d(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.EXPIRED)
  onExpired(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED)
  onPostExpiryGrace(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.DEPOSIT_REFUND_DUE)
  onDepositRefundDue(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.RENEWAL_APPROVED)
  onRenewalApproved(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.RENEWAL_REJECTED)
  onRenewalRejected(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.INVOICE_ISSUED)
  onInvoiceIssued(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.INVOICE_CANCELLED)
  onInvoiceCancelled(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.PAYMENT_REMIND)
  onPaymentRemind(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.INVOICE_PAID)
  onInvoicePaid(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.PAYMENT_RECEIVED)
  onPaymentReceived(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.INVOICE_MARKED_OVERDUE)
  onInvoiceOverdue(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.CURE_PERIOD_ACTIVATED)
  onCurePeriod(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.FINE_INVOICE_CREATED)
  onFineCreated(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(BillingEventPatterns.REFUND_REQUESTED)
  onRefundRequested(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(MeteringEventPatterns.WINDOW_OPENED)
  onMeterWindowOpened(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(MeteringEventPatterns.SPIKE_ALERT)
  onMeterSpikeAlert(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(MeteringEventPatterns.OVERDUE_READING)
  onMeterOverdueReading(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ServicesEventPatterns.APPOINTMENT_REMIND)
  onAppointmentRemind(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.SERVICE_AUTO_ACCEPTED)
  onServiceAutoAccepted(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.WARRANTY_EXPIRED)
  onWarrantyExpired(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.CHANGE_ORDER_CANCELLED)
  onChangeOrderCancelled(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(TriggerEventPatterns.AWAITING_APPROVAL)
  onAwaitingApproval(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.VIOLATION_CASE_CREATED)
  onViolationCaseCreated(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.PENALTY_ENFORCED)
  onPenaltyEnforced(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.RESTRICTION_LIFTED)
  onRestrictionLifted(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ContractEventPatterns.APPEAL_REMEDIED)
  onAppealRemedied(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ComplianceEventPatterns.DOCUMENT_EXPIRING)
  onComplianceExpiring(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ComplianceEventPatterns.PROVIDER_LOCKED)
  onProviderLocked(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ComplianceEventPatterns.PII_PURGE_BLOCKED)
  onPiiPurgeBlocked(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(ComplianceEventPatterns.PII_PURGED)
  onPiiPurged(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }

  @EventPattern(SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED)
  onIntegrityTamper(@Payload() envelope: EventEnvelope<any>) { return this.eventsService.handleDomainEvent(envelope); }
}
