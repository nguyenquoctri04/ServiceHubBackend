import { randomUUID } from 'crypto';
import { PrismaClientLike } from '../contracts/envelope.types';
import { ProjectionCheckpointService } from './projection-checkpoint.service';

export interface CursorBackfillOptions<TRow extends { id: string }> {
  prisma: PrismaClientLike;
  checkpointService: ProjectionCheckpointService;
  projectionName: string;
  sourceService: string;
  snapshotId?: string;
  batchSize?: number;
  throttleMs?: number;
  fetchBatch: (cursor: string | null, limit: number) => Promise<TRow[]>;
  applyBatch: (rows: TRow[]) => Promise<number>;
}

export interface CursorBackfillSummary {
  snapshotId: string;
  batchesProcessed: number;
  rowsProcessed: number;
  rowsApplied: number;
  lastCursor: string | null;
}

/**
 * Consistent cursor-based backfill runner (CQRS §6.3):
 * - Opens a checkpoint (`RUNNING`) with `snapshotId`
 * - Reads `ORDER BY id` batches (`default 500`), checkpoints `snapshotCursor` after each batch
 * - Marks `COMPLETED` on finish or `FAILED` on exception.
 */
export async function runCursorBackfill<TRow extends { id: string }>(
  options: CursorBackfillOptions<TRow>,
): Promise<CursorBackfillSummary> {
  const snapshotId = options.snapshotId || randomUUID();
  const batchSize = Math.max(1, options.batchSize ?? 500);

  await options.checkpointService.startBackfill(options.prisma, {
    projectionName: options.projectionName,
    sourceService: options.sourceService,
    snapshotId,
  });

  let cursor: string | null = null;
  let batchesProcessed = 0;
  let rowsProcessed = 0;
  let rowsApplied = 0;

  try {
    while (true) {
      const batch = await options.fetchBatch(cursor, batchSize);
      if (!batch || batch.length === 0) {
        break;
      }

      const applied = await options.applyBatch(batch);
      batchesProcessed++;
      rowsProcessed += batch.length;
      rowsApplied += applied;
      cursor = batch[batch.length - 1].id;

      await options.checkpointService.advanceCursor(
        options.prisma,
        options.projectionName,
        cursor,
      );

      if (batch.length < batchSize) {
        break;
      }

      if (options.throttleMs && options.throttleMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.throttleMs));
      }
    }

    await options.checkpointService.completeBackfill(
      options.prisma,
      options.projectionName,
      cursor,
    );

    return {
      snapshotId,
      batchesProcessed,
      rowsProcessed,
      rowsApplied,
      lastCursor: cursor,
    };
  } catch (error) {
    await options.checkpointService
      .failBackfill(options.prisma, options.projectionName)
      .catch(() => undefined);
    throw error;
  }
}

export interface ShadowRebuildOptions<TRow extends { id: string }> {
  prisma: PrismaClientLike;
  checkpointService: ProjectionCheckpointService;
  projectionName: string;
  sourceService: string;
  batchSize?: number;
  prepareShadow: (nextVersion: number) => Promise<void>;
  fetchBatch: (cursor: string | null, limit: number) => Promise<TRow[]>;
  applyToShadow: (rows: TRow[], nextVersion: number) => Promise<number>;
  swapShadow: (nextVersion: number) => Promise<void>;
}

/**
 * Independent Shadow Rebuild runner (CQRS §6.3):
 * Bumps `projectionSchemaVersion`, populates shadow target, atomically swaps/promotes,
 * and marks checkpoint `COMPLETED`.
 */
export async function runShadowRebuild<TRow extends { id: string }>(
  options: ShadowRebuildOptions<TRow>,
): Promise<{ schemaVersion: number; rowsRebuilt: number }> {
  const bumped = await options.checkpointService.bumpSchemaVersion(
    options.prisma,
    options.projectionName,
    options.sourceService,
  );
  const nextVersion = bumped.projectionSchemaVersion;

  await options.prepareShadow(nextVersion);

  const summary = await runCursorBackfill({
    prisma: options.prisma,
    checkpointService: options.checkpointService,
    projectionName: options.projectionName,
    sourceService: options.sourceService,
    snapshotId: `rebuild-v${nextVersion}-${randomUUID()}`,
    batchSize: options.batchSize,
    fetchBatch: options.fetchBatch,
    applyBatch: (rows) => options.applyToShadow(rows, nextVersion),
  });

  await options.swapShadow(nextVersion);

  return {
    schemaVersion: nextVersion,
    rowsRebuilt: summary.rowsApplied,
  };
}
