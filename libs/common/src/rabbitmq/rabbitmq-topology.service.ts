import { Injectable, OnModuleInit, Logger, Optional, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqplib from 'amqplib';
import { SERVICE_IDENTITY } from '../security/secure-rpc.service';
import { ServiceIdentity } from '../security/hmac.type';
import {
  AiDisputeEventPatterns,
  BillingEventPatterns,
  ComplianceEventPatterns,
  ContractEventPatterns,
  DisputeEventPatterns,
  MeteringEventPatterns,
  SecurityEventPatterns,
  ServicesEventPatterns,
  TriggerEventPatterns,
  ViolationEventPatterns,
} from '../constants/event.patterns';
import { NotificationPatterns } from '../constants/notification.patterns';

export const TOPIC_EXCHANGE = 'servicehub.events';
export const DLX_EXCHANGE = 'servicehub.dlx';
export const DLQ_QUEUE = 'servicehub_dlq';

export const SERVICE_QUEUES = {
  IDENTITY: 'identity_queue',
  CATALOG: 'catalog_queue',
  CONTRACT: 'contract_queue',
  SIGNATURE: 'signature_queue',
  BILLING: 'billing_queue',
  NOTIFICATION: 'notification_queue',
  AUDIT: 'audit_queue',
} as const;

export const QUEUE_TOPIC_BINDINGS: Record<string, string[]> = {
  // catalog_queue chỉ nhận chuyển đổi trạng thái hợp đồng tác động phòng
  [SERVICE_QUEUES.CATALOG]: [
    ContractEventPatterns.ACTIVATED,
    ContractEventPatterns.CANCELLED,
    ContractEventPatterns.TERMINATED,
  ],

  // billing_queue chỉ nhận các event từ contract/violation (tránh bind billing.# tự ăn event của chính mình)
  [SERVICE_QUEUES.BILLING]: [
    ContractEventPatterns.CANCELLED,
    ContractEventPatterns.EXPIRED,
    ContractEventPatterns.ACTIVATION_FAILED,
    ContractEventPatterns.SERVICE_AUTO_ACCEPTED,
    ContractEventPatterns.WARRANTY_EXPIRED,
    ContractEventPatterns.CHANGE_ORDER_CANCELLED,
    ViolationEventPatterns.FINE_IMPOSED,
    ViolationEventPatterns.REFUND_REQUESTED,
    BillingEventPatterns.PENALTY_IMPOSED,
    BillingEventPatterns.B2C_COMPENSATION_PROPOSED,
    BillingEventPatterns.ESCROW_RELEASE_REQUESTED,
    BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED,
    BillingEventPatterns.DEPOSIT_REFUND_REQUESTED,
    BillingEventPatterns.VIOLATION_REFUND_APPROVED,
  ],

  // contract_queue chỉ nhận explicit keys từ ngoài (tuyệt đối không bind contract.# hay billing.# tránh self-loop)
  [SERVICE_QUEUES.CONTRACT]: [
    BillingEventPatterns.INVOICE_PAID,
    BillingEventPatterns.INVOICE_ISSUED,
    BillingEventPatterns.INVOICE_MARKED_OVERDUE,
    MeteringEventPatterns.SPIKE_DETECTED,
    ComplianceEventPatterns.DOCUMENT_EXPIRING,
    ComplianceEventPatterns.DOCUMENT_EXPIRED,
    ServicesEventPatterns.BOOKING_COMPLETED,
    ServicesEventPatterns.BOOKING_CANCELLED,
    DisputeEventPatterns.OPENED,
    DisputeEventPatterns.RESOLVED,
    ViolationEventPatterns.CASE_CREATED,
    ViolationEventPatterns.APPEAL_RESOLVED,
    AiDisputeEventPatterns.REQUESTED,
    ContractEventPatterns.SERVICE_COMPLETED,
    ContractEventPatterns.ACTIVATED,
  ],

  // notification_queue chỉ bind tường minh các event mà NotificationEventsController / ConversationsController xử lý
  [SERVICE_QUEUES.NOTIFICATION]: [
    ContractEventPatterns.SERVICE_REGISTRATION_REQUESTED,
    ContractEventPatterns.SENT_FOR_SIGNING,
    ContractEventPatterns.SIGN_REMINDER,
    ContractEventPatterns.ACTIVATED,
    ContractEventPatterns.CANCELLED,
    ContractEventPatterns.TERMINATED,
    ContractEventPatterns.DEPOSIT_CHECK_REMINDER,
    ContractEventPatterns.CHECKIN_CONFIRMED,
    ContractEventPatterns.EXPIRY_NOTICE_30D,
    ContractEventPatterns.EXPIRY_NOTICE_7D,
    ContractEventPatterns.EXPIRED,
    ContractEventPatterns.POST_EXPIRY_GRACE_CLOSED,
    ContractEventPatterns.DEPOSIT_REFUND_DUE,
    ContractEventPatterns.SERVICE_AUTO_ACCEPTED,
    ContractEventPatterns.WARRANTY_EXPIRED,
    ContractEventPatterns.CHANGE_ORDER_CANCELLED,
    ContractEventPatterns.VIOLATION_CASE_CREATED,
    ContractEventPatterns.PENALTY_ENFORCED,
    ContractEventPatterns.RESTRICTION_LIFTED,
    ContractEventPatterns.APPEAL_REMEDIED,
    ContractEventPatterns.RENEWAL_APPROVED,
    ContractEventPatterns.RENEWAL_REJECTED,
    BillingEventPatterns.INVOICE_ISSUED,
    BillingEventPatterns.PAYMENT_REMIND,
    BillingEventPatterns.INVOICE_PAID,
    BillingEventPatterns.PAYMENT_RECEIVED,
    BillingEventPatterns.INVOICE_MARKED_OVERDUE,
    BillingEventPatterns.CURE_PERIOD_ACTIVATED,
    BillingEventPatterns.FINE_INVOICE_CREATED,
    BillingEventPatterns.REFUND_REQUESTED,
    MeteringEventPatterns.WINDOW_OPENED,
    MeteringEventPatterns.SPIKE_ALERT,
    MeteringEventPatterns.OVERDUE_READING,
    ServicesEventPatterns.APPOINTMENT_REMIND,
    TriggerEventPatterns.AWAITING_APPROVAL,
    ComplianceEventPatterns.DOCUMENT_EXPIRING,
    ComplianceEventPatterns.PROVIDER_LOCKED,
    ComplianceEventPatterns.PII_PURGE_BLOCKED,
    ComplianceEventPatterns.PII_PURGED,
    SecurityEventPatterns.INTEGRITY_TAMPER_DETECTED,
    ViolationEventPatterns.CASE_RESOLVED,
    // Session security — đăng nhập từ nơi khác
    NotificationPatterns.SESSION_DISPLACED,
    // In-app notification trực tiếp từ các service (khóa tài khoản, mở khóa...)
    NotificationPatterns.CREATE_IN_APP,
  ],

  // identity_queue nhận khóa tuân thủ và lệnh ẩn danh/xóa PII sau retention
  [SERVICE_QUEUES.IDENTITY]: [
    ComplianceEventPatterns.PROVIDER_LOCKED,
    ComplianceEventPatterns.PII_PURGED,
  ],

  // audit_queue nhận log trực tiếp + toàn bộ sự kiện nhạy cảm cần truy vết bất biến
  [SERVICE_QUEUES.AUDIT]: [
    'audit.#',
    'security.#',
    'trigger.#',
    'compliance.#',
    ContractEventPatterns.ACTIVATED,
    ContractEventPatterns.CANCELLED,
    ContractEventPatterns.TERMINATED,
    ContractEventPatterns.EXPIRED,
    ContractEventPatterns.TRIGGERS_FROZEN,
    ContractEventPatterns.TRIGGERS_RESUMED,
    ContractEventPatterns.VIOLATION_CASE_CREATED,
    ContractEventPatterns.PENALTY_ENFORCED,
    ContractEventPatterns.RESTRICTION_LIFTED,
    ContractEventPatterns.APPEAL_REMEDIED,
    ContractEventPatterns.RENEWAL_APPROVED,
    ContractEventPatterns.RENEWAL_REJECTED,
    BillingEventPatterns.PENALTY_IMPOSED,
    BillingEventPatterns.REFUND_REQUESTED,
    BillingEventPatterns.ESCROW_RELEASE_REQUESTED,
    BillingEventPatterns.WARRANTY_DEPOSIT_RELEASED,
  ],
};

@Injectable()
export class RabbitMqTopologyService implements OnModuleInit {
  private readonly logger = new Logger(RabbitMqTopologyService.name);

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(SERVICE_IDENTITY) private readonly identity?: ServiceIdentity,
  ) {}

  async onModuleInit() {
    const url = this.config.get<string>('RABBITMQ_URL');
    if (!url) {
      return;
    }

    // Chỉ chạy khởi tạo Topology 1 lần duy nhất từ API Gateway để không lãng phí connection
    const gatewayName = this.config.get<string>('API_GATEWAY_NAME') || 'api-gateway';
    const isGateway = this.identity?.name === gatewayName;
    if (!isGateway) {
      return;
    }

    try {
      this.logger.log('Đang kiểm tra và khởi tạo RabbitMQ Topology (Exchanges & Queues)...');
      const conn = await amqplib.connect(url);
      const ch = await conn.createChannel();

      // 1. Tạo Exchanges
      await ch.assertExchange(TOPIC_EXCHANGE, 'topic', { durable: true });
      await ch.assertExchange(DLX_EXCHANGE, 'direct', { durable: true });

      // 2. Tạo Dead Letter Queue và bind vào DLX
      await ch.assertQueue(DLQ_QUEUE, { durable: true });
      await ch.bindQueue(DLQ_QUEUE, DLX_EXCHANGE, 'dead_letter');

      // 3. Khởi tạo 7 service queues với thuộc tính Dead Letter
      const queueArgs = {
        'x-dead-letter-exchange': DLX_EXCHANGE,
        'x-dead-letter-routing-key': 'dead_letter',
      };

      for (const queue of Object.values(SERVICE_QUEUES)) {
        await ch.assertQueue(queue, { durable: true, arguments: queueArgs });
      }

      // 4. Gỡ các wildcard binding cũ dễ gây self-loop hoặc nhận thừa event rồi bind tường minh từng routing key
      const staleBindings: Array<[string, string]> = [
        [SERVICE_QUEUES.CATALOG, 'contract.#'],
        [SERVICE_QUEUES.BILLING, 'contract.#'],
        [SERVICE_QUEUES.BILLING, 'violation.#'],
        [SERVICE_QUEUES.BILLING, 'billing.#'],
        [SERVICE_QUEUES.CONTRACT, 'billing.#'],
        [SERVICE_QUEUES.CONTRACT, 'contract.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'contract.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'billing.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'metering.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'services.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'compliance.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'security.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'trigger.#'],
        [SERVICE_QUEUES.NOTIFICATION, 'violation.#'],
      ];
      for (const [queue, routingKey] of staleBindings) {
        try {
          await ch.unbindQueue(queue, TOPIC_EXCHANGE, routingKey);
        } catch {
          // Bỏ qua nếu binding cũ chưa tồn tại trên broker
        }
      }

      for (const [queue, routingKeys] of Object.entries(QUEUE_TOPIC_BINDINGS)) {
        for (const routingKey of routingKeys) {
          await ch.bindQueue(queue, TOPIC_EXCHANGE, routingKey);
        }
      }

      // 5. ĐÓNG KẾT NỐI NGAY LẬP TỨC để trả connection về cho CloudAMQP
      await ch.close();
      await conn.close();

      this.logger.log('✅ RabbitMQ Topology (Exchanges, Queues, Explicit Bindings) đã thiết lập thành công!');
    } catch (err: any) {
      this.logger.warn(`Không thể khởi tạo RabbitMQ Topology lúc này (${err?.message || err}). Server sẽ thử lại khi kết nối.`);
    }
  }
}
