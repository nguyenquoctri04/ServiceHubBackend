import { Injectable, Logger } from '@nestjs/common';

export interface RetentionPurgeOptions {
  olderThanDays?: number;
  batchSize?: number;
}

export interface RetentionPurgeResult {
  purgedOutbox: number;
  purgedInbox: number;
}

@Injectable()
export class ReliabilityRetentionService {
  private readonly logger = new Logger(ReliabilityRetentionService.name);

  /**
   * Dọn dẹp an toàn các bản ghi Outbox, Inbox, IdempotencyRecord và RequestJob đã hoàn tất quá hạn.
   * QUY TẮC BẢO MẬT & KIỂM TOÁN (W0-05, D-14, D-15):
   * - Dùng đúng cột hiện hữu (`publishedAt`/`occurredAt`, `processedAt`/`receivedAt`, composite PK)
   * - KHÔNG BAO GIỜ xóa `PENDING`, `PUBLISHING`, `RETRY_WAIT`, `QUARANTINED`, `HANDED_OFF`,
   *   `PROCESSING`, `ACCEPTED`, `IN_PROGRESS`, `UNKNOWN`, `FAILED`, `DEAD_LETTER`, hoặc `TAMPERED`.
   */
  async purgeOldRecords(prisma: any, options: RetentionPurgeOptions = {}): Promise<RetentionPurgeResult> {
    const olderThanDays = options.olderThanDays ?? 7;
    const batchSize = options.batchSize ?? 1000;
    const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);

    let totalPurgedOutbox = 0;
    let totalPurgedInbox = 0;

    try {
      // 1. Dọn dẹp Outbox: chỉ xóa PUBLISHED (hoặc EXPIRED command) quá cutoffDate
      if (prisma.outboxMessage) {
        const outboxToDelete = await prisma.outboxMessage.findMany({
          where: {
            status: { in: ['PUBLISHED', 'EXPIRED'] },
            OR: [
              { publishedAt: { lt: cutoffDate } },
              { publishedAt: null, occurredAt: { lt: cutoffDate } },
            ],
          },
          select: { id: true },
          take: batchSize,
        });

        if (outboxToDelete.length > 0) {
          const ids = outboxToDelete.map((row: { id: string }) => row.id);
          const res = await prisma.outboxMessage.deleteMany({
            where: {
              id: { in: ids },
              status: { in: ['PUBLISHED', 'EXPIRED'] },
            },
          });
          totalPurgedOutbox = res.count;
          this.logger.log(`[Retention] Đã xóa ${res.count} bản ghi Outbox (PUBLISHED/EXPIRED) cũ hơn ${olderThanDays} ngày.`);
        }
      }

      // 2. Dọn dẹp Inbox: chỉ xóa PROCESSED quá cutoffDate (hỗ trợ cả composite PK cũ lẫn C2 PK mới)
      if (prisma.inboxMessage) {
        if (typeof prisma.$executeRaw === 'function') {
          const deletedCount = await prisma.$executeRaw`
            DELETE FROM inbox_message
            WHERE ctid IN (
              SELECT ctid
              FROM inbox_message
              WHERE status = 'PROCESSED'
                AND COALESCE(processed_at, received_at) < ${cutoffDate}
              LIMIT ${batchSize}
            )
          `;
          totalPurgedInbox = Number(deletedCount || 0);
          if (totalPurgedInbox > 0) {
            this.logger.log(`[Retention] Đã xóa ${totalPurgedInbox} bản ghi Inbox (PROCESSED) cũ hơn ${olderThanDays} ngày.`);
          }
        } else {
          const inboxToDelete = await prisma.inboxMessage.findMany({
            where: {
              status: 'PROCESSED',
              OR: [
                { processedAt: { lt: cutoffDate } },
                { processedAt: null, receivedAt: { lt: cutoffDate } },
              ],
            },
            take: batchSize,
          });

          if (inboxToDelete.length > 0) {
            const compositeRows = inboxToDelete
              .map((row: any) => {
                if (row.consumerName && row.source && row.messageId) {
                  return { consumerName: row.consumerName, source: row.source, messageId: row.messageId };
                }
                if (row.consumerName && row.eventId) {
                  return { consumerName: row.consumerName, eventId: row.eventId };
                }
                return null;
              })
              .filter(Boolean);

            const whereClause =
              compositeRows.length > 0
                ? { status: 'PROCESSED', OR: compositeRows }
                : { status: 'PROCESSED', id: { in: inboxToDelete.map((r: any) => r.id).filter(Boolean) } };

            const res = await prisma.inboxMessage.deleteMany({ where: whereClause });
            totalPurgedInbox = res.count;
            this.logger.log(`[Retention] Đã xóa ${res.count} bản ghi Inbox (PROCESSED) cũ hơn ${olderThanDays} ngày.`);
          }
        }
      }

      // 3. Dọn dẹp IdempotencyRecord (D-14): chỉ xóa COMPLETED / FAILED_FINAL đã quá expires_at
      //    và KHÔNG liên kết với RequestJob đang ACCEPTED / PROCESSING / UNKNOWN
      if (prisma.idempotencyRecord) {
        const now = new Date();
        if (prisma.requestJob && typeof prisma.$executeRaw === 'function') {
          await prisma.$executeRaw`
            DELETE FROM idempotency_record r
            WHERE r.ctid IN (
              SELECT r2.ctid
              FROM idempotency_record r2
              WHERE r2.status IN ('COMPLETED', 'FAILED_FINAL')
                AND r2.expires_at < ${now}
                AND (
                  r2.operation_id IS NULL
                  OR NOT EXISTS (
                    SELECT 1
                    FROM request_job j
                    WHERE j.id::text = r2.operation_id
                      AND j.status IN ('ACCEPTED', 'PROCESSING', 'UNKNOWN')
                  )
                )
              LIMIT ${batchSize}
            )
          `;
        } else {
          await prisma.idempotencyRecord.deleteMany({
            where: {
              status: { in: ['COMPLETED', 'FAILED_FINAL'] },
              expiresAt: { lt: now },
            },
          });
        }
      }

      // 4. Dọn dẹp RequestJob (D-14): chỉ xóa COMPLETED / FAILED_FINAL đã quá purge_after (cấm xóa ACCEPTED / PROCESSING / UNKNOWN)
      if (prisma.requestJob) {
        const now = new Date();
        await prisma.requestJob.deleteMany({
          where: {
            status: { in: ['COMPLETED', 'FAILED_FINAL'] },
            purgeAfter: { lt: now },
          },
        });
      }
    } catch (error: any) {
      this.logger.error(`[Retention] Lỗi dọn dẹp dữ liệu cũ: ${error?.message || error}`);
      throw error;
    }

    return {
      purgedOutbox: totalPurgedOutbox,
      purgedInbox: totalPurgedInbox,
    };
  }
}

