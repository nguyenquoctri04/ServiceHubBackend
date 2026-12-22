import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ClauseTriggerEvaluatorService } from '../evaluator/clause-trigger-evaluator.service';
import { PenaltyCapValidatorService } from '../validators/penalty-cap-validator.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { TriggerHandlerRegistry } from '../handlers/trigger-handler.registry';
import { BusinessHoursFilter } from './business-hours.filter';
import { ComplianceEventPatterns, EventAggregateTypes, TriggerEventPatterns } from '@app/common';
import { OutboxService } from '@app/common/reliability/outbox.service';
import {
  TriggerExecutionStatus,
  TriggerRiskLevel,
  ViolationCaseStatus,
  ViolationTargetType,
  ContractStatus,
  ContractFreezeReasonType,
} from '@prisma/client-contract';

export interface SchedulerBatchResult {
  processed: number;
  succeeded: number;
  awaitingApproval: number;
  deferred: number;
  paused: number;
  failed: number;
}

@Injectable()
export class CursorTriggerSchedulerWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CursorTriggerSchedulerWorker.name);
  private timer?: NodeJS.Timeout;
  private isProcessing = false;
  private lastCursorId?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly evaluator: ClauseTriggerEvaluatorService,
    private readonly penaltyValidator: PenaltyCapValidatorService,
    private readonly ledger: TriggerExecutionLedgerService,
    private readonly outboxService: OutboxService,
    private readonly disputeFreezeService: DisputeFreezeService,
    @Optional() private readonly handlerRegistry?: TriggerHandlerRegistry,
  ) { }

  onModuleInit() {
    if (process.env.TRIGGER_SCHEDULER_ENABLED === 'false') {
      this.logger.warn('CursorTriggerSchedulerWorker is disabled via TRIGGER_SCHEDULER_ENABLED=false');
      return;
    }

    const intervalMs = parseInt(process.env.TRIGGER_POLL_INTERVAL_MS || '10000', 10);
    this.timer = setInterval(() => {
      void this.runTick();
    }, intervalMs);
    this.timer.unref();

    this.logger.log(`CursorTriggerSchedulerWorker initialized (Polling every ${intervalMs}ms with cursor pagination)`);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async runTick(): Promise<SchedulerBatchResult | null> {
    if (this.isProcessing) return null;
    this.isProcessing = true;
    try {
      await this.observeUnpausedDisputes();
      await this.observeResolvedDisputes();
      return await this.processPendingBatch(50);
    } catch (err: any) {
      this.logger.error(`Error during CursorTriggerSchedulerWorker runTick: ${err?.message || err}`);
      return null;
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Non-invasive Dispute Observer:
   * Tự động quét các ViolationCase mới tạo ở trạng thái REPORTED
   * mà Hợp đồng chưa được bật cờ isExecutionPaused.
   * Kích hoạt DisputeFreezeService mà không cần sửa bất kỳ file nào trong customer.violations.*!
   */
  async observeUnpausedDisputes(): Promise<number> {
    try {
      const unpausedDisputes = await this.prisma.violationCase.findMany({
        where: {
          status: ViolationCaseStatus.REPORTED,
          contract: { isExecutionPaused: false },
        },
        select: { id: true, contractId: true, description: true },
        take: 10,
      });

      for (const item of unpausedDisputes) {
        await this.disputeFreezeService.freezeContractTriggers(
          item.contractId,
          `Tự động phong tỏa theo báo cáo vi phạm #${item.id}: ${item.description}`,
          item.id,
          ContractFreezeReasonType.COMPLIANCE,
        );
      }

      return unpausedDisputes.length;
    } catch (err: any) {
      this.logger.error(`Error in observeUnpausedDisputes: ${err?.message || err}`);
      return 0;
    }
  }

  /**
   * Non-invasive Dispute Resolution Observer:
   * Tự động quét các hợp đồng đang bị phong tỏa (isExecutionPaused = true)
   * nhưng toàn bộ khiếu nại/vi phạm đã được giải quyết hoặc bác bỏ (0 vụ REPORTED).
   * Kích hoạt unfreezeContractTriggers để phục hồi các trigger execution về SCHEDULED.
   */
  async observeResolvedDisputes(): Promise<number> {
    try {
      const pausedContracts = await this.prisma.contract.findMany({
        where: {
          isExecutionPaused: true,
          status: { notIn: [ContractStatus.CANCELLED, ContractStatus.TERMINATED] },
          violationCases: {
            none: {
              status: ViolationCaseStatus.REPORTED,
            },
          },
        },
        select: { id: true },
        take: 10,
      });

      for (const contract of pausedContracts) {
        await this.disputeFreezeService.unfreezeContractTriggers(
          contract.id,
          'AUTOMATED_OBSERVER',
          'Tự động giải tỏa phong tỏa khi tất cả báo cáo vi phạm đã được giải quyết hoặc bác bỏ.',
          ContractFreezeReasonType.COMPLIANCE,
        );
      }

      return pausedContracts.length;
    } catch (err: any) {
      this.logger.error(`Error in observeResolvedDisputes: ${err?.message || err}`);
      return 0;
    }
  }

  /**
   * Processes a cursor-paginated batch of SCHEDULED trigger executions ready to run.
   */
  async processPendingBatch(batchSize = 50): Promise<SchedulerBatchResult> {
    const now = new Date();
    const result: SchedulerBatchResult = {
      processed: 0,
      succeeded: 0,
      awaitingApproval: 0,
      deferred: 0,
      paused: 0,
      failed: 0,
    };

    // Query pending items using cursor pagination
    const executions = await this.prisma.triggerExecution.findMany({
      where: {
        status: TriggerExecutionStatus.SCHEDULED,
        nextAttemptAt: { lte: now },
      },
      take: batchSize,
      ...(this.lastCursorId ? { skip: 1, cursor: { id: this.lastCursorId } } : {}),
      orderBy: { id: 'asc' },
      include: {
        contract: true,
        triggerVersion: {
          include: {
            triggerDefinition: true,
          },
        },
      },
    });

    if (executions.length === 0) {
      this.lastCursorId = undefined;
      return result;
    }

    this.lastCursorId = executions[executions.length - 1].id;

    for (const item of executions) {
      result.processed++;

      // 1. Check Dispute Freeze Hook
      if (item.contract.isExecutionPaused) {
        await this.ledger.transitionStatus(item.id, TriggerExecutionStatus.PAUSED_DISPUTE, {
          errorMessage: 'Hợp đồng đang tạm dừng thực thi do tranh chấp hoặc khiếu nại chưa giải quyết.',
        });
        result.paused++;
        continue;
      }

      // 2. Check Business Hours Policy
      const riskLevel = item.triggerVersion.triggerDefinition.riskLevel;
      const inputPayload = (item.inputSnapshot as Record<string, any>) || {};
      const bypassHours = riskLevel === TriggerRiskLevel.HIGH || Boolean(inputPayload.bypassBusinessHours);

      if (!bypassHours && !BusinessHoursFilter.isWithinBusinessHours(now)) {
        const nextSlot = BusinessHoursFilter.getNextBusinessHourSlot(now, 5, 25);
        await this.prisma.triggerExecution.update({
          where: { id: item.id },
          data: { nextAttemptAt: nextSlot },
        });
        result.deferred++;
        continue;
      }

      // 3. Acquire Execution Lock (Transition SCHEDULED -> EVALUATING)
      try {
        await this.ledger.transitionStatus(item.id, TriggerExecutionStatus.EVALUATING);
      } catch {
        // Concurrently claimed by another worker or status changed
        continue;
      }

      // 4. Evaluate Rule AST
      try {
        const conditionAst = item.triggerVersion.conditionAst as any;
        const evalContext = {
          triggerCode: item.triggerVersion.triggerDefinition.code,
          contract: {
            id: item.contract.id,
            contractNumber: item.contract.contractNumber,
            status: item.contract.status,
            providerId: item.contract.providerId,
            customerId: item.contract.customerId,
            startDate: item.contract.startDate,
            endDate: item.contract.endDate,
            isExecutionPaused: item.contract.isExecutionPaused,
            depositAmount: item.contract.depositAmount,
            termsParameters: (item.contract as any).termsParameters || {},
          },
          input: inputPayload,
          now: now.toISOString(),
        };

        const isMatched = this.evaluator.evaluate(conditionAst, evalContext);

        if (!isMatched) {
          // Condition not satisfied: complete as SUCCEEDED (no-op condition false)
          await this.ledger.transitionStatus(item.id, TriggerExecutionStatus.SUCCEEDED, {
            resultPayload: {
              matched: false,
              reason: 'Condition evaluated to false at scheduled check time.',
              evaluatedAt: now.toISOString(),
            },
          });
          result.succeeded++;
          continue;
        }

        // 5. Human Gate vs Integrity Tamper & PII Retention vs Safe Action Execution
        const triggerCode = item.triggerVersion.triggerDefinition.code;
        const isIntegrityTamper = triggerCode === 'TRIG_INTEGRITY_TAMPER';
        const isPiiPurge = triggerCode === 'TRIG_PII_RETENTION_PURGE';
        const requiresViolationApproval = riskLevel === TriggerRiskLevel.HIGH && !isIntegrityTamper && !isPiiPurge;

        if (requiresViolationApproval) {
          // High Risk (Violation/Compliance Lock): Chuyển AWAITING_APPROVAL và tạo ViolationCase chờ con người duyệt
          await this.prisma.$transaction(async (tx) => {
            await this.ledger.transitionStatus(
              item.id,
              TriggerExecutionStatus.AWAITING_APPROVAL,
              {
                resultPayload: {
                  matched: true,
                  requiresApproval: true,
                },
              },
              tx,
            );

            // Ensure violation rule exists
            let rule = await tx.violationRule.findFirst({
              where: { name: 'AUTO_TRIGGER_VIOLATION' },
            });
            if (!rule) {
              rule = await tx.violationRule.create({
                data: {
                  name: 'AUTO_TRIGGER_VIOLATION',
                  description: 'Tự động tạo từ điều khoản hợp đồng Service Hub',
                  targetType: ViolationTargetType.CUSTOMER,
                  isActive: true,
                  createdAt: now,
                  updatedAt: now,
                },
              });
            }

            await tx.violationCase.create({
              data: {
                violationRuleId: rule.id,
                contractId: item.contractId,
                providerId: item.contract.providerId,
                reportedBy: item.contract.providerId,
                status: ViolationCaseStatus.REPORTED,
                description: `[Tự động] Đề xuất chế tài từ điều khoản: ${item.triggerVersion.triggerDefinition.name}`,
                occurredAt: now,
                isAutoGenerated: true,
                triggerExecutionId: item.id,
                createdAt: now,
                updatedAt: now,
              },
            });

            await this.outboxService.publishLocal(tx, {
              aggregateType: EventAggregateTypes.CONTRACT,
              aggregateId: item.contractId,
              aggregateRevision: item.contract.revision,
              orderingKey: item.contractId,
              eventType: TriggerEventPatterns.AWAITING_APPROVAL,
              payload: {
                executionId: item.id,
                triggerCode,
                providerId: item.contract.providerId,
                evaluatedAt: now.toISOString(),
              },
            });
          });

          result.awaitingApproval++;
        } else if (isIntegrityTamper) {
          // TRIG_INTEGRITY_TAMPER:
          // Chạy đối soát hash ngay; nếu lệch hash thì đóng băng hợp đồng ngay lập tức,
          // đẩy cảnh báo CRITICAL cho Admin + AuditLog và chuyển execution sang AWAITING_APPROVAL chờ Admin mở khóa.
          let awaitingAdminUnlock = false;
          await this.prisma.$transaction(async (tx) => {
            let handlerResult: any = { executed: true };
            const handler = this.handlerRegistry?.get(triggerCode);
            if (handler) {
              handlerResult = await handler.execute({
                executionId: item.id,
                contract: item.contract,
                triggerVersion: item.triggerVersion,
                inputSnapshot: inputPayload,
                tx,
                now,
                outboxService: this.outboxService,
              });
            }

            awaitingAdminUnlock = handlerResult?.actionTaken === 'INTEGRITY_TAMPER_DETECTED_FROZEN';

            if (awaitingAdminUnlock) {
              await this.ledger.transitionStatus(
                item.id,
                TriggerExecutionStatus.AWAITING_APPROVAL,
                {
                  resultPayload: {
                    matched: true,
                    requiresApproval: true,
                    humanGateType: 'ADMIN_SECURITY_UNLOCK',
                    handlerResult,
                  },
                },
                tx,
              );

              await this.outboxService.publishLocal(tx, {
                aggregateType: EventAggregateTypes.CONTRACT,
                aggregateId: item.contractId,
                aggregateRevision: item.contract.revision,
                orderingKey: item.contractId,
                eventType: TriggerEventPatterns.AWAITING_APPROVAL,
                payload: {
                  executionId: item.id,
                  triggerCode,
                  humanGateType: 'ADMIN_SECURITY_UNLOCK',
                  severity: 'CRITICAL',
                  evaluatedAt: now.toISOString(),
                },
              });
            } else {
              await this.ledger.transitionStatus(
                item.id,
                TriggerExecutionStatus.SUCCEEDED,
                {
                  resultPayload: {
                    matched: true,
                    executed: true,
                    handlerResult,
                  },
                },
                tx,
              );
            }
          });

          if (awaitingAdminUnlock) {
            result.awaitingApproval++;
          } else {
            result.succeeded++;
          }
        } else if (isPiiPurge) {
          // TRIG_PII_RETENTION_PURGE:
          // Chạy tự động theo lịch nếu 0 LegalHold ACTIVE và 0 ViolationCase đang mở (chống race condition).
          await this.prisma.$transaction(async (tx) => {
            const openViolation = tx.violationCase?.findFirst
              ? await tx.violationCase.findFirst({
                  where: {
                    contractId: item.contractId,
                    status: { in: [ViolationCaseStatus.REPORTED] },
                  },
                  select: { id: true, status: true },
                })
              : null;

            let handlerResult: any;
            if (openViolation) {
              await this.outboxService.publishLocal(tx, {
                aggregateType: EventAggregateTypes.CONTRACT,
                aggregateId: item.contractId,
                aggregateRevision: item.contract.revision,
                orderingKey: item.contractId,
                eventType: ComplianceEventPatterns.PII_PURGE_BLOCKED,
                payload: {
                  contractId: item.contractId,
                  contractNumber: item.contract.contractNumber,
                  openViolationCaseId: openViolation.id,
                  reason: 'Có hồ sơ vi phạm/tranh chấp đang mở chưa giải quyết.',
                  blockedAt: now.toISOString(),
                  executionId: item.id,
                },
              });
              handlerResult = {
                success: true,
                actionTaken: 'PURGE_BLOCKED_BY_OPEN_VIOLATION',
                resultPayload: { blocked: true, openViolationCaseId: openViolation.id },
              };
            } else {
              const handler = this.handlerRegistry?.get(triggerCode);
              handlerResult = handler
                ? await handler.execute({
                    executionId: item.id,
                    contract: item.contract,
                    triggerVersion: item.triggerVersion,
                    inputSnapshot: inputPayload,
                    tx,
                    now,
                    outboxService: this.outboxService,
                  })
                : { executed: true };
            }

            await this.ledger.transitionStatus(
              item.id,
              TriggerExecutionStatus.SUCCEEDED,
              {
                resultPayload: {
                  matched: true,
                  executed: true,
                  handlerResult,
                },
              },
              tx,
            );

            await this.outboxService.publishLocal(tx, {
              aggregateType: EventAggregateTypes.CONTRACT,
              aggregateId: item.contractId,
              aggregateRevision: item.contract.revision,
              orderingKey: item.contractId,
              eventType: TriggerEventPatterns.EXECUTED_SAFE,
              payload: {
                executionId: item.id,
                triggerCode,
                actionConfig: item.triggerVersion.actionConfig,
                handlerResult,
                executedAt: now.toISOString(),
              },
            });
          });

          result.succeeded++;
        } else {
          // Safe Action: Execute directly (delegating to custom handler if registered) and transition to SUCCEEDED
          await this.prisma.$transaction(async (tx) => {
            let handlerResult: any = { executed: true };
            const handler = this.handlerRegistry?.get(item.triggerVersion.triggerDefinition.code);
            if (handler) {
              handlerResult = await handler.execute({
                executionId: item.id,
                contract: item.contract,
                triggerVersion: item.triggerVersion,
                inputSnapshot: inputPayload,
                tx,
                now,
                outboxService: this.outboxService,
              });
            }

            await this.ledger.transitionStatus(
              item.id,
              TriggerExecutionStatus.SUCCEEDED,
              {
                resultPayload: {
                  matched: true,
                  executed: true,
                  handlerResult,
                },
              },
              tx,
            );

            await this.outboxService.publishLocal(tx, {
              aggregateType: EventAggregateTypes.CONTRACT,
              aggregateId: item.contractId,
              aggregateRevision: item.contract.revision,
              orderingKey: item.contractId,
              eventType: TriggerEventPatterns.EXECUTED_SAFE,
              payload: {
                executionId: item.id,
                triggerCode: item.triggerVersion.triggerDefinition.code,
                actionConfig: item.triggerVersion.actionConfig,
                handlerResult,
                executedAt: now.toISOString(),
              },
            });
          });

          result.succeeded++;
        }
      } catch (evalError: any) {
        this.logger.error(`Execution failed for trigger item ${item.id}: ${evalError?.message || evalError}`);

        // Transition to FAILED_RETRYABLE (Ledger will auto-escalate to FAILED_FINAL if maxAttempts reached)
        await this.ledger.transitionStatus(item.id, TriggerExecutionStatus.FAILED_RETRYABLE, {
          errorMessage: evalError?.message || String(evalError),
          maxAttempts: 3,
        });

        result.failed++;
      }
    }

    return result;
  }
}
