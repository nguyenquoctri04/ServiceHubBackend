import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { PublishOutboxOptions, OutboxMessageRow } from './reliability.types';

/**
 * Chuẩn hóa JSON đệ quy sắp xếp key theo alphabet (Canonical JSON).
 * Ngăn chặn lỗi lệch mã hash do PostgreSQL JSONB tự động hoán đổi thứ tự các thuộc tính.
 */
export function canonicalizeJson(obj: any): string {
  // JSON.stringify bỏ qua thuộc tính undefined trong object và chuyển
  // undefined trong array thành null. Chuẩn hóa giống vậy để chữ ký khớp
  // với JSONB sau khi lưu và đọc lại từ PostgreSQL.
  if (obj === undefined) {
    return 'null';
  }
  // JSON.stringify chuyển Date thành chuỗi ISO thông qua toJSON(). Nếu coi
  // Date như object thường, Object.keys(Date) rỗng và chữ ký trước/sau JSONB
  // sẽ khác nhau ({} so với chuỗi ISO).
  if (obj instanceof Date) {
    return JSON.stringify(obj.toJSON());
  }
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  // Giữ cùng hành vi với JSON.stringify cho các kiểu dữ liệu có toJSON(),
  // ví dụ Decimal/Buffer khi chúng xuất hiện trong payload.
  if (typeof obj.toJSON === 'function') {
    const jsonValue = obj.toJSON();
    if (jsonValue !== obj) {
      return canonicalizeJson(jsonValue);
    }
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalizeJson).join(',') + ']';
  }
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalizeJson(obj[k])).join(',') + '}';
}

/**
 * Lấy khóa HMAC dùng chung cho Outbox & CloudEvents verification.
 */
export function resolveEventHmacSecret(configService?: ConfigService): string {
  return (
    configService?.get<string>('OUTBOX_HMAC_SECRET') ||
    configService?.get<string>('HMAC_SECRET') ||
    configService?.get<string>('API_GATEWAY_SECRET') ||
    'servicehub-outbox-internal-key-change-in-prod'
  );
}

/**
 * Tạo chữ ký HMAC-SHA256 cho EventEnvelope truyền qua RabbitMQ (chống CloudEvents spoofing).
 */
export function computeCloudEventSignature(
  envelope: {
    id?: string;
    eventType: string;
    source?: string;
    subject?: string;
    aggregateId?: string;
    aggregateRevision?: number;
    payload: any;
    occurredAt?: string;
    timestamp?: string;
  },
  secret: string,
): string {
  const payloadJson = typeof envelope.payload === 'string' ? envelope.payload : canonicalizeJson(envelope.payload ?? {});
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
  const ts = envelope.occurredAt || envelope.timestamp || '';
  const raw = [
    envelope.id || '',
    envelope.eventType,
    envelope.source || '',
    envelope.subject || '',
    envelope.aggregateId || '',
    envelope.aggregateRevision ?? '',
    payloadHash,
    ts,
  ].join(':');
  return createHmac('sha256', secret).update(raw).digest('hex');
}

export function verifyCloudEventSignature(
  envelope: any,
  secret: string,
): boolean {
  if (!envelope?.eventSignature || typeof envelope.eventSignature !== 'string') {
    return false;
  }
  const expected = computeCloudEventSignature(envelope, secret);
  try {
    return timingSafeEqual(Buffer.from(envelope.eventSignature), Buffer.from(expected));
  } catch {
    return false;
  }
}

@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly hmacSecret: string;

  constructor(private readonly configService: ConfigService) {
    this.hmacSecret = resolveEventHmacSecret(this.configService);
  }

  getHmacSecret(): string {
    return this.hmacSecret;
  }

  /**
   * Tính toán chữ ký HMAC cho bản ghi Outbox nhằm chống can thiệp trực tiếp từ SQL Console.
   */
  computeSignature(
    eventType: string,
    aggregateId: string,
    aggregateRevision: number,
    payloadHash: string,
    occurredAt: Date | string,
  ): string {
    const occurredAtIso = typeof occurredAt === 'string' ? new Date(occurredAt).toISOString() : occurredAt.toISOString();
    const raw = `${eventType}:${aggregateId}:${aggregateRevision}:${payloadHash}:${occurredAtIso}`;
    return createHmac('sha256', this.hmacSecret).update(raw).digest('hex');
  }

  /**
   * Xác thực tính toàn vẹn của một dòng Outbox.
   */
  verifySignature(row: OutboxMessageRow): boolean {
    if (!row.rowSignature) return false;
    const payloadJson = typeof row.payload === 'string' ? row.payload : canonicalizeJson(row.payload);
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
    const expected = this.computeSignature(
      row.eventType,
      row.aggregateId,
      row.aggregateRevision,
      payloadHash,
      new Date(row.occurredAt),
    );
    try {
      return timingSafeEqual(Buffer.from(row.rowSignature), Buffer.from(expected));
    } catch {
      return false;
    }
  }

  /**
   * Ghi sự kiện vào bảng outbox_message trong cùng Local Transaction của Prisma.
   */
  async publishLocal(
    tx: any,
    options: PublishOutboxOptions,
  ): Promise<OutboxMessageRow> {
    const now = new Date();
    const revision = options.aggregateRevision ?? 1;

    const subject =
      options.subject ||
      (typeof options.payload?.executionId === 'string' && options.payload.executionId) ||
      options.aggregateId;

    // Idempotent: khóa theo eventType + aggregateId + aggregateRevision + subject
    // (nhắc nhở/trigger lặp lại tự tách theo subject=executionId mà không đụng bản ghi revision cũ).
    const existing = await tx.outboxMessage.findFirst({
      where: {
        eventType: options.eventType,
        aggregateId: options.aggregateId,
        aggregateRevision: revision,
        ...(options.subject || options.payload?.executionId ? { subject } : {}),
      },
    });
    if (existing) {
      return existing;
    }

    const payloadJson = typeof options.payload === 'string' ? options.payload : canonicalizeJson(options.payload);
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
    const rowSignature = this.computeSignature(
      options.eventType,
      options.aggregateId,
      revision,
      payloadHash,
      now,
    );

    const data = {
      specVersion: '1.0',
      eventType: options.eventType,
      source: options.source || 'servicehub.internal',
      subject,
      orderingKey: options.orderingKey ? String(options.orderingKey) : options.aggregateId,
      aggregateType: options.aggregateType,
      aggregateId: options.aggregateId,
      aggregateRevision: revision,
      payload: options.payload,
      rowSignature,
      status: 'PENDING',
      attemptCount: 0,
      maxAttempts: 5,
      nextAttemptAt: now,
      correlationId: options.correlationId || null,
      occurredAt: now,
    };

    return tx.outboxMessage.create({ data });
  }
}
