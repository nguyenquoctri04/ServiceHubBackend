import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  TriggerExecution,
  TriggerExecutionStatus,
  Prisma,
} from '@prisma/client-contract';

export interface RecordExecutionInput {
  triggerVersionId: string;
  triggerCode: string;
  contractId: string;
  contractRevisionId?: string;
  occurrenceKey: string;
  idempotencyKey: string;
  inputSnapshot?: Record<string, any>;
  nextAttemptAt?: Date;
}

export interface TransitionStatusOptions {
  resultPayload?: Record<string, any>;
  errorMessage?: string;
  maxAttempts?: number;
}

@Injectable()
export class TriggerExecutionLedgerService {
  private readonly logger = new Logger(TriggerExecutionLedgerService.name);

  // Ma trận chuyển trạng thái hợp lệ (Valid State Transitions)
  private readonly allowedTransitions: Record<TriggerExecutionStatus, TriggerExecutionStatus[]> = {
    SCHEDULED: [
      TriggerExecutionStatus.EVALUATING,
      TriggerExecutionStatus.CANCELLED,
      TriggerExecutionStatus.PAUSED_DISPUTE,
    ],
    EVALUATING: [
      TriggerExecutionStatus.SUCCEEDED,
      TriggerExecutionStatus.FAILED_RETRYABLE,
      TriggerExecutionStatus.FAILED_FINAL,
      TriggerExecutionStatus.AWAITING_APPROVAL,
      TriggerExecutionStatus.PAUSED_DISPUTE,
      TriggerExecutionStatus.CANCELLED,
    ],
    AWAITING_APPROVAL: [
      TriggerExecutionStatus.SUCCEEDED,
      TriggerExecutionStatus.CANCELLED,
      TriggerExecutionStatus.FAILED_FINAL,
      TriggerExecutionStatus.PAUSED_DISPUTE,
    ],
    PAUSED_DISPUTE: [
      TriggerExecutionStatus.SCHEDULED,
      TriggerExecutionStatus.EVALUATING,
      TriggerExecutionStatus.CANCELLED,
    ],
    FAILED_RETRYABLE: [
      TriggerExecutionStatus.SCHEDULED,
      TriggerExecutionStatus.EVALUATING,
      TriggerExecutionStatus.FAILED_FINAL,
      TriggerExecutionStatus.CANCELLED,
    ],
    SUCCEEDED: [], // Trạng thái kết thúc (Terminal)
    FAILED_FINAL: [], // Trạng thái kết thúc (Terminal)
    CANCELLED: [], // Trạng thái kết thúc (Terminal)
  };

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Tạo khóa thực thi duy nhất (Unique Execution Key)
   */
  public buildExecutionKey(triggerCode: string, contractId: string, occurrenceKey: string): string {
    return `${triggerCode.trim().toUpperCase()}_${contractId}_${occurrenceKey.trim()}`;
  }

  /**
   * Đăng ký hoặc lấy bản ghi thực thi với cơ chế chống chạy trùng (Idempotent Ledger Entry)
   */
  public async recordOrGetExecution(
    input: RecordExecutionInput,
  ): Promise<{ execution: TriggerExecution; isNew: boolean }> {
    const executionKey = this.buildExecutionKey(
      input.triggerCode,
      input.contractId,
      input.occurrenceKey,
    );

    // 1. Kiểm tra trạng thái tranh chấp / đóng băng của hợp đồng (Dispute Freeze Hook)
    const contract = await this.prisma.contract.findUnique({
      where: { id: input.contractId },
      select: { id: true, isExecutionPaused: true },
    });

    if (!contract) {
      throw new NotFoundException(`Contract with ID ${input.contractId} not found`);
    }

    const initialStatus = contract.isExecutionPaused
      ? TriggerExecutionStatus.PAUSED_DISPUTE
      : TriggerExecutionStatus.SCHEDULED;

    // 2. Cố gắng tạo bản ghi mới với Unique Constraint trên executionKey
    try {
      const execution = await this.prisma.triggerExecution.create({
        data: {
          triggerVersionId: input.triggerVersionId,
          contractId: input.contractId,
          contractRevisionId: input.contractRevisionId,
          executionKey,
          idempotencyKey: input.idempotencyKey,
          status: initialStatus,
          inputSnapshot: input.inputSnapshot ?? Prisma.DbNull,
          attemptCount: 0,
          nextAttemptAt: input.nextAttemptAt,
        },
      });

      return { execution, isNew: true };
    } catch (err: any) {
      // P2002: Unique constraint violation (đã có worker khác tạo trước)
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.debug(`ExecutionKey ${executionKey} already exists. Returning existing entry.`);
        const existing = await this.prisma.triggerExecution.findUnique({
          where: { executionKey },
        });

        if (!existing) {
          throw err;
        }

        return { execution: existing, isNew: false };
      }

      throw err;
    }
  }

  /**
   * Chuyển trạng thái lượt thực thi theo đúng State Machine
   */
  public async transitionStatus(
    executionId: string,
    toStatus: TriggerExecutionStatus,
    options: TransitionStatusOptions = {},
    tx?: Prisma.TransactionClient,
  ): Promise<TriggerExecution> {
    const db = tx ?? this.prisma;
    const current = await db.triggerExecution.findUnique({
      where: { id: executionId },
    });

    if (!current) {
      throw new NotFoundException(`TriggerExecution with ID ${executionId} not found`);
    }

    // Kiểm tra tính hợp lệ của bước chuyển trạng thái
    const validNextStatuses = this.allowedTransitions[current.status] || [];
    if (!validNextStatuses.includes(toStatus)) {
      throw new BadRequestException(
        `Invalid status transition from ${current.status} to ${toStatus} for TriggerExecution ${executionId}`,
      );
    }

    const now = new Date();
    const updateData: Prisma.TriggerExecutionUpdateInput = {
      status: toStatus,
    };

    if (options.resultPayload !== undefined) {
      updateData.resultPayload = options.resultPayload ?? Prisma.DbNull;
    }

    if (toStatus === TriggerExecutionStatus.SUCCEEDED) {
      updateData.executedAt = now;
    }

    if (toStatus === TriggerExecutionStatus.FAILED_RETRYABLE) {
      const maxAttempts = options.maxAttempts ?? 3;
      const nextAttempt = current.attemptCount + 1;
      updateData.attemptCount = nextAttempt;

      if (nextAttempt >= maxAttempts) {
        // Hết số lần thử lại -> Chuyển thành FAILED_FINAL
        updateData.status = TriggerExecutionStatus.FAILED_FINAL;
        updateData.nextAttemptAt = null;
      } else {
        // Exponential Backoff: 60s, 120s, 240s...
        const backoffSeconds = Math.min(60 * Math.pow(2, current.attemptCount), 3600);
        updateData.nextAttemptAt = new Date(now.getTime() + backoffSeconds * 1000);
      }
    }

    return db.triggerExecution.update({
      where: { id: executionId },
      data: updateData,
    });
  }

  /**
   * Kiểm tra xem hợp đồng có đang bị đóng băng tranh chấp không
   */
  public async isDisputePaused(contractId: string): Promise<boolean> {
    const contract = await this.prisma.contract.findUnique({
      where: { id: contractId },
      select: { isExecutionPaused: true },
    });

    return Boolean(contract?.isExecutionPaused);
  }
}