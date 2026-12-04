import { Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { isObservable, lastValueFrom } from 'rxjs';
import { computeCloudEventSignature, OutboxService } from './outbox.service';
import { OutboxMessageRow, EventEnvelope } from './reliability.types';

const PUBLISH_CONCURRENCY = 10;
const CLAIM_LEASE_MS = 30_000;

@Injectable()
export class OutboxPollerService {
  private readonly logger = new Logger(OutboxPollerService.name);

  constructor(private readonly outboxService: OutboxService) {}

  /**
   * Two-phase Outbox Relay:
   * Phase 1 (DB Transaction ngắn): Khóa hàng SKIP LOCKED, verify chữ ký DB (TAMPERED),
   * gia hạn lease tạm (nextAttemptAt + 30s) rồi đóng transaction để không giữ lock khi gọi RabbitMQ.
   * Phase 2 (Ngoài Transaction): Ký HMAC CloudEvent + publish qua Broker (có giới hạn concurrency),
   * sau đó cập nhật PUBLISHED hoặc tăng attemptCount / DEAD_LETTER.
   */
  async processPendingMessages(
    prisma: any,
    clientProxy: ClientProxy,
    batchSize = 50,
  ): Promise<number> {
    const claimPending = async (tx: any): Promise<OutboxMessageRow[]> => {
      const now = new Date();
      const pendingRows: OutboxMessageRow[] = await tx.$queryRaw`
        SELECT 
          id, spec_version as "specVersion", event_type as "eventType", source, subject,
          ordering_key as "orderingKey", aggregate_type as "aggregateType", aggregate_id as "aggregateId",
          aggregate_revision as "aggregateRevision", payload, row_signature as "rowSignature",
          status, attempt_count as "attemptCount", max_attempts as "maxAttempts",
          next_attempt_at as "nextAttemptAt", last_error_code as "lastErrorCode",
          last_error_message as "lastErrorMessage", correlation_id as "correlationId",
          occurred_at AT TIME ZONE 'UTC' as "occurredAt", published_at as "publishedAt"
        FROM outbox_message
        WHERE status = 'PENDING' AND next_attempt_at <= ${now}
        ORDER BY occurred_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED;
      `;

      if (!pendingRows || pendingRows.length === 0) {
        return [];
      }

      const validRows: OutboxMessageRow[] = [];
      for (const row of pendingRows) {
        if (!this.outboxService.verifySignature(row)) {
          this.logger.error(
            `[SECURITY ALERT] Phát hiện bản ghi Outbox ${row.id} có chữ ký HMAC không hợp lệ! Nghi vấn can thiệp DB trực tiếp.`,
          );
          await tx.outboxMessage.update({
            where: { id: row.id },
            data: {
              status: 'TAMPERED',
              lastErrorCode: 'INVALID_ROW_SIGNATURE',
              lastErrorMessage: 'Chữ ký số nội bộ của dòng dữ liệu không khớp.',
            },
          });
          continue;
        }
        validRows.push(row);
      }

      if (validRows.length > 0 && typeof tx.outboxMessage?.updateMany === 'function') {
        await tx.outboxMessage.updateMany({
          where: { id: { in: validRows.map((row) => row.id) } },
          data: { nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS) },
        });
      }

      return validRows;
    };

    const validRows =
      typeof prisma.$transaction === 'function'
        ? await prisma.$transaction(claimPending, { timeout: 5000 })
        : await claimPending(prisma);

    if (validRows.length === 0) {
      return 0;
    }

    const secret =
      typeof (this.outboxService as any).getHmacSecret === 'function'
        ? (this.outboxService as any).getHmacSecret()
        : '';

    let processedCount = 0;

    for (let i = 0; i < validRows.length; i += PUBLISH_CONCURRENCY) {
      const chunk = validRows.slice(i, i + PUBLISH_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map(async (row) => {
          const envelope: EventEnvelope = {
            id: row.id,
            specVersion: row.specVersion || '1.0',
            eventType: row.eventType,
            source: row.source,
            subject: row.subject,
            orderingKey: row.orderingKey,
            aggregateType: row.aggregateType,
            aggregateId: row.aggregateId,
            aggregateRevision: row.aggregateRevision,
            payload: row.payload,
            correlationId: row.correlationId || undefined,
            occurredAt: new Date(row.occurredAt).toISOString(),
          };
          if (secret) {
            envelope.eventSignature = computeCloudEventSignature(envelope, secret);
          }

          try {
            const emitResult = clientProxy.emit(row.eventType, envelope) as unknown;
            if (isObservable(emitResult)) {
              await lastValueFrom(emitResult);
            } else if (emitResult && typeof (emitResult as Promise<unknown>).then === 'function') {
              await emitResult;
            }

            await prisma.outboxMessage.update({
              where: { id: row.id },
              data: {
                status: 'PUBLISHED',
                publishedAt: new Date(),
              },
            });
            return true;
          } catch (error: any) {
            const maxAttempts = row.maxAttempts ?? 5;
            const nextAttemptCount = (row.attemptCount ?? 0) + 1;
            const isDeadLetter = nextAttemptCount >= maxAttempts;
            const delayMs = Math.min(Math.pow(2, row.attemptCount ?? 0) * 1000, 60000);
            const nextAttemptAt = new Date(Date.now() + delayMs);

            this.logger.warn(
              `[OutboxPoller] Thất bại khi phát event ${row.id} (${row.eventType}). Lần thử: ${nextAttemptCount}/${maxAttempts}. Lỗi: ${error?.message}`,
            );

            await prisma.outboxMessage.update({
              where: { id: row.id },
              data: {
                attemptCount: nextAttemptCount,
                nextAttemptAt,
                status: isDeadLetter ? 'DEAD_LETTER' : 'PENDING',
                lastErrorCode: error?.name || 'EMIT_ERROR',
                lastErrorMessage: error?.message || String(error),
              },
            });
            return false;
          }
        }),
      );

      processedCount += results.filter(
        (res) => res.status === 'fulfilled' && res.value === true,
      ).length;
    }

    return processedCount;
  }
}
