import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { AppealStatus, ContractStatus, ViolationCaseStatus } from '@prisma/client-contract';
import { RedisService, releaseRedisLock, tryAcquireRedisLock, SecureRpcService } from '@app/common';
import { ProviderBillingPatterns } from '@app/common/constants/provider.billing.patterns';
import { PrismaService } from '../../prisma/prisma.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { BusinessHoursFilter } from './business-hours.filter';

export interface ScannerSummary {
  scheduled: number;
  skipped: number;
}

const DEFAULT_BATCH_SIZE = 100;
const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

@Injectable()
export class TriggerScheduleScannerWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TriggerScheduleScannerWorker.name);
  private minuteTimer?: NodeJS.Timeout;
  private hourlyTimer?: NodeJS.Timeout;
  private dailyTimer?: NodeJS.Timeout;
  private runningGroups = new Set<string>();
  private lastWeeklyRunDate?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: TriggerExecutionLedgerService,
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() @Inject('SIGNATURE_SERVICE') private readonly signatureClient?: ClientProxy,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.TRIGGER_SCANNER_ENABLED === 'false') {
      return;
    }

    const minuteMs = parseInt(process.env.TRIGGER_SCAN_MINUTE_MS || '60000', 10);
    const hourlyMs = parseInt(process.env.TRIGGER_SCAN_HOURLY_MS || String(60 * 60 * 1000), 10);
    const dailyMs = parseInt(process.env.TRIGGER_SCAN_DAILY_MS || String(6 * 60 * 60 * 1000), 10);

    this.minuteTimer = setInterval(() => {
      void this.runMinuteScan();
    }, minuteMs);
    this.minuteTimer.unref();

    this.hourlyTimer = setInterval(() => {
      void this.runHourlyScan();
    }, hourlyMs);
    this.hourlyTimer.unref();

    this.dailyTimer = setInterval(() => {
      void this.runDailyScan();
      void this.runWeeklyScan();
    }, dailyMs);
    this.dailyTimer.unref();

    this.logger.log('TriggerScheduleScannerWorker initialized with cursor pagination & distributed Redis locks.');
  }

  onModuleDestroy() {
    if (this.minuteTimer) clearInterval(this.minuteTimer);
    if (this.hourlyTimer) clearInterval(this.hourlyTimer);
    if (this.dailyTimer) clearInterval(this.dailyTimer);
  }

  isGroupEnabled(group: string): boolean {
    const raw = process.env.TRIGGER_SCANNER_GROUPS;
    if (!raw || !raw.trim()) return true;
    const enabled = raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return enabled.includes(group.toLowerCase());
  }

  private getVnDateString(date: Date): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: VN_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }

  private getVnDayOfMonth(date: Date): number {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: VN_TIMEZONE,
      day: '2-digit',
    }).formatToParts(date);
    return Number(parts.find((p) => p.type === 'day')?.value || date.getUTCDate());
  }

  private getVnDayOfWeek(date: Date): string {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: VN_TIMEZONE,
      weekday: 'short',
    }).format(date);
  }

  private async getEffectiveTriggerVersion(triggerCode: string): Promise<{ id: string; code: string } | null> {
    const def = await this.prisma.triggerDefinition.findUnique({
      where: { code: triggerCode },
      include: {
        versions: {
          where: { status: 'EFFECTIVE' },
          orderBy: { version: 'desc' },
          take: 1,
        },
      },
    });
    if (!def || !def.isActive || def.versions.length === 0) return null;
    return { id: def.versions[0].id, code: def.code };
  }

  private async enqueueExecution(
    trigger: { id: string; code: string },
    contractId: string,
    occurrenceKey: string,
    inputSnapshot: Record<string, any>,
    nextAttemptAt: Date,
  ): Promise<boolean> {
    const { isNew } = await this.ledger.recordOrGetExecution({
      triggerVersionId: trigger.id,
      triggerCode: trigger.code,
      contractId,
      occurrenceKey,
      idempotencyKey: `${trigger.code}:${contractId}:${occurrenceKey}`,
      inputSnapshot,
      nextAttemptAt,
    });
    return isNew;
  }

  /**
   * Chu kỳ phút:
   * - TRIG_PREPAYMENT_EXPIRY (sau 2h + 5p grace để tránh đụng timer ở customer.contracts.service.ts)
   * - TRIG_RESTRICTION_AUTO_LIFT (Restriction có endAt <= now)
   * - TRIG_APPOINTMENT_REMIND (Hợp đồng dịch vụ ngoài sắp tới hạn 24h / 2h)
   */
  async runMinuteScan(now = new Date()): Promise<ScannerSummary> {
    if (this.runningGroups.has('minute')) return { scheduled: 0, skipped: 0 };
    const lockKey = 'sh:lock:contract:trigger-scanner:minute';
    const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 55);
    if (!lockToken) return { scheduled: 0, skipped: 0 };

    this.runningGroups.add('minute');
    let scheduled = 0;
    let skipped = 0;

    try {
      // 1. TRIG_PREPAYMENT_EXPIRY
      if (this.isGroupEnabled('lifecycle')) {
        const trigger = await this.getEffectiveTriggerVersion('TRIG_PREPAYMENT_EXPIRY');
        if (trigger) {
          const threshold = new Date(now.getTime() - (2 * 60 + 5) * 60 * 1000);
          const pendingContracts = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.PENDING_PAYMENT,
              roomId: null,
              isExecutionPaused: false,
              signedAt: { not: null, lte: threshold },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, signedAt: true },
          });
          for (const contract of pendingContracts) {
            if (!contract.signedAt) continue;
            const added = await this.enqueueExecution(
              trigger,
              contract.id,
              `prepay_exp_${contract.id}`,
              { bypassBusinessHours: true, signedAt: contract.signedAt },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      // 2. TRIG_RESTRICTION_AUTO_LIFT
      if (this.isGroupEnabled('compliance')) {
        const trigger = await this.getEffectiveTriggerVersion('TRIG_RESTRICTION_AUTO_LIFT');
        if (trigger) {
          const expiredRestrictions = await this.prisma.restriction.findMany({
            where: {
              isDeleted: false,
              endAt: { lte: now },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: {
              id: true,
              providerId: true,
              scopeType: true,
              endAt: true,
              violationAction: { select: { violationCase: { select: { contractId: true } } } },
            },
          });
          for (const item of expiredRestrictions) {
            const contractId = item.violationAction?.violationCase?.contractId;
            if (!contractId) continue;
            const added = await this.enqueueExecution(
              trigger,
              contractId,
              `lift_${item.id}`,
              {
                restrictionId: item.id,
                providerId: item.providerId,
                scopeType: item.scopeType,
                bypassBusinessHours: true,
              },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      // 3. TRIG_APPOINTMENT_REMIND
      if (this.isGroupEnabled('services')) {
        const trigger = await this.getEffectiveTriggerVersion('TRIG_APPOINTMENT_REMIND');
        if (trigger) {
          const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
          const activeServiceContracts = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.ACTIVE,
              roomId: null,
              isExecutionPaused: false,
              startDate: { gte: now, lte: in24h },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, startDate: true, contractNumber: true },
          });
          for (const c of activeServiceContracts) {
            const diffHours = (new Date(c.startDate).getTime() - now.getTime()) / (1000 * 60 * 60);
            const stage = diffHours <= 2 ? '2H' : '24H';
            const added = await this.enqueueExecution(
              trigger,
              c.id,
              `appt_${c.id}_${stage}`,
              {
                hoursBefore: stage === '2H' ? 2 : 24,
                appointmentTime: new Date(c.startDate).toISOString(),
                bypassBusinessHours: stage === '2H',
              },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      return { scheduled, skipped };
    } finally {
      this.runningGroups.delete('minute');
      await releaseRedisLock(this.redisService, lockKey, lockToken);
    }
  }

  /**
   * Chu kỳ giờ:
   * - TRIG_SIGN_EXPIRY (nhắc ký sau 48h, tự hủy sau 7 ngày)
   * - TRIG_CHANGE_ORDER_EXPIRY (báo giá phát sinh quá 24h chưa duyệt)
   */
  async runHourlyScan(now = new Date()): Promise<ScannerSummary> {
    if (this.runningGroups.has('hourly')) return { scheduled: 0, skipped: 0 };
    const lockKey = 'sh:lock:contract:trigger-scanner:hourly';
    const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 50 * 60);
    if (!lockToken) return { scheduled: 0, skipped: 0 };

    this.runningGroups.add('hourly');
    let scheduled = 0;
    let skipped = 0;

    try {
      if (this.isGroupEnabled('lifecycle')) {
        const trigger = await this.getEffectiveTriggerVersion('TRIG_SIGN_EXPIRY');
        if (trigger) {
          const threshold48h = new Date(now.getTime() - 48 * 60 * 60 * 1000);
          const pendingSign = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.PENDING_SIGNATURE,
              isExecutionPaused: false,
              createdAt: { lte: threshold48h },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, createdAt: true },
          });
          for (const c of pendingSign) {
            const diffHours = (now.getTime() - new Date(c.createdAt).getTime()) / (1000 * 60 * 60);
            const stage = diffHours >= 168 ? 'CANCEL_168H' : 'REMIND_48H';
            const scheduledAt =
              stage === 'CANCEL_168H'
                ? now
                : BusinessHoursFilter.scheduleExecutionTime(now, false, 5, 25);
            const added = await this.enqueueExecution(
              trigger,
              c.id,
              `sign_exp_${c.id}_${stage}`,
              { stage, diffHours: Math.floor(diffHours), bypassBusinessHours: stage === 'CANCEL_168H' },
              scheduledAt,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      if (this.isGroupEnabled('services')) {
        const trigger = await this.getEffectiveTriggerVersion('TRIG_CHANGE_ORDER_EXPIRY');
        if (trigger) {
          const threshold24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          const pendingChangeOrders = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.ACTIVE,
              isExecutionPaused: false,
              updatedAt: { lte: threshold24h },
              termsParameters: { path: ['pendingChangeOrderId'], not: null as any },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, termsParameters: true },
          });
          for (const c of pendingChangeOrders) {
            const params = (c.termsParameters as any) || {};
            const changeOrderId = params.pendingChangeOrderId;
            if (!changeOrderId) continue;
            const added = await this.enqueueExecution(
              trigger,
              c.id,
              `co_exp_${changeOrderId}`,
              {
                changeOrderId,
                description: params.pendingChangeOrderDescription || 'Báo giá phát sinh',
                proposedAmount: Number(params.pendingChangeOrderAmount || 0),
                bypassBusinessHours: true,
              },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      return { scheduled, skipped };
    } finally {
      this.runningGroups.delete('hourly');
      await releaseRedisLock(this.redisService, lockKey, lockToken);
    }
  }

  /**
   * Chu kỳ hàng ngày (giờ VN Asia/Ho_Chi_Minh):
   * - TRIG_DEPOSIT_CHECK, TRIG_CHECKIN_INSPECTION_CONFIRM, TRIG_EXPIRY_NOTICE_30D,
   *   TRIG_EXPIRY_NOTICE_7D, TRIG_CONTRACT_EXPIRE, TRIG_POST_EXPIRY_GRACE,
   *   TRIG_DEPOSIT_REFUND_DUE (reminder only)
   * - TRIG_METER_WINDOW_OPEN, TRIG_METER_OVERDUE_READ
   * - TRIG_WARRANTY_EXPIRY, TRIG_APPEAL_WINDOW_EXPIRE, TRIG_INTEGRITY_TAMPER
   */
  async runDailyScan(now = new Date()): Promise<ScannerSummary> {
    if (this.runningGroups.has('daily')) return { scheduled: 0, skipped: 0 };
    const todayStr = this.getVnDateString(now);
    const lockKey = `sh:lock:contract:trigger-scanner:daily:${todayStr}`;
    const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 5 * 60 * 60);
    if (!lockToken) return { scheduled: 0, skipped: 0 };

    this.runningGroups.add('daily');
    let scheduled = 0;
    let skipped = 0;

    try {
      const vnDay = this.getVnDayOfMonth(now);
      const periodMonth = todayStr.slice(0, 7);

      // A. Lifecycle & Expiry Triggers
      if (this.isGroupEnabled('lifecycle')) {
        const depositTrigger = await this.getEffectiveTriggerVersion('TRIG_DEPOSIT_CHECK');
        if (depositTrigger) {
          const threshold3d = new Date(now.getTime() - 3 * 86_400_000);
          const unpaidDepositContracts = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.PENDING_PAYMENT,
              roomId: { not: null },
              isExecutionPaused: false,
              createdAt: { lte: threshold3d },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, createdAt: true },
          });
          for (const c of unpaidDepositContracts) {
            const diffDays = Math.floor((now.getTime() - new Date(c.createdAt).getTime()) / 86_400_000);
            const stage = diffDays >= 5 ? 'DAY5' : 'DAY3';
            const added = await this.enqueueExecution(
              depositTrigger,
              c.id,
              `dep_check_${c.id}_${stage}`,
              { diffDays, stage },
              BusinessHoursFilter.scheduleExecutionTime(now, false, 5, 25),
            );
            if (added) scheduled++;
            else skipped++;
          }
        }

        const checkinTrigger = await this.getEffectiveTriggerVersion('TRIG_CHECKIN_INSPECTION_CONFIRM');
        if (checkinTrigger) {
          const ago48h = new Date(now.getTime() - 48 * 3600 * 1000);
          const ago7d = new Date(now.getTime() - 7 * 86_400_000);
          const checkinContracts = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.ACTIVE,
              roomId: { not: null },
              isExecutionPaused: false,
              startDate: { lte: ago48h, gte: ago7d },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true },
          });
          for (const c of checkinContracts) {
            const added = await this.enqueueExecution(
              checkinTrigger,
              c.id,
              `checkin_${c.id}`,
              { bypassBusinessHours: true },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }

        const [exp30Trigger, exp7Trigger, expireTrigger] = await Promise.all([
          this.getEffectiveTriggerVersion('TRIG_EXPIRY_NOTICE_30D'),
          this.getEffectiveTriggerVersion('TRIG_EXPIRY_NOTICE_7D'),
          this.getEffectiveTriggerVersion('TRIG_CONTRACT_EXPIRE'),
        ]);

        if (exp30Trigger || exp7Trigger || expireTrigger) {
          const in30d = new Date(now.getTime() + 30 * 86_400_000);
          const activeContracts = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.ACTIVE,
              isExecutionPaused: false,
              endDate: { lte: in30d },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, endDate: true },
          });

          for (const c of activeContracts) {
            if (!c.endDate) continue;
            const endStr = this.getVnDateString(new Date(c.endDate));
            const daysUntilEnd = Math.ceil((new Date(c.endDate).getTime() - now.getTime()) / 86_400_000);

            if (daysUntilEnd <= 0 && expireTrigger) {
              const added = await this.enqueueExecution(
                expireTrigger,
                c.id,
                `expire_${c.id}_${endStr}`,
                { bypassBusinessHours: true, endDate: endStr },
                now,
              );
              if (added) scheduled++;
              else skipped++;
            } else if (daysUntilEnd > 0 && daysUntilEnd <= 7 && exp7Trigger) {
              const added = await this.enqueueExecution(
                exp7Trigger,
                c.id,
                `exp7_${c.id}_${endStr}`,
                { daysUntilEnd, endDate: endStr },
                BusinessHoursFilter.scheduleExecutionTime(now, false, 5, 25),
              );
              if (added) scheduled++;
              else skipped++;
            } else if (daysUntilEnd > 7 && daysUntilEnd <= 30 && exp30Trigger) {
              const added = await this.enqueueExecution(
                exp30Trigger,
                c.id,
                `exp30_${c.id}_${endStr}`,
                { daysUntilEnd, endDate: endStr },
                BusinessHoursFilter.scheduleExecutionTime(now, false, 5, 25),
              );
              if (added) scheduled++;
              else skipped++;
            }
          }
        }

        const postGraceTrigger = await this.getEffectiveTriggerVersion('TRIG_POST_EXPIRY_GRACE');
        if (postGraceTrigger) {
          const ago3d = new Date(now.getTime() - 3 * 86_400_000);
          const expiredContracts = await this.prisma.contract.findMany({
            where: { status: ContractStatus.EXPIRED, isExecutionPaused: false, updatedAt: { lte: ago3d } },
            orderBy: { id: 'asc' }, take: DEFAULT_BATCH_SIZE, select: { id: true, updatedAt: true },
          });
          for (const contract of expiredContracts) {
            const daysSinceExpired = Math.floor((now.getTime() - new Date(contract.updatedAt).getTime()) / 86_400_000);
            const added = await this.enqueueExecution(
              postGraceTrigger,
              contract.id,
              `post_grace_${contract.id}`,
              { bypassBusinessHours: true, daysSinceExpired },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }

        // Nhắc xử lý hoàn cọc sau thời gian kiểm tra 15 ngày; ledger hoàn tiền vẫn chỉ do Billing xử lý từ contract.expired.
        const depositRefundDueTrigger = await this.getEffectiveTriggerVersion('TRIG_DEPOSIT_REFUND_DUE');
        if (depositRefundDueTrigger) {
          const refundDueBefore = new Date(now.getTime() - 15 * 86_400_000);
          const dueContracts = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.EXPIRED,
              isExecutionPaused: false,
              roomId: { not: null },
              depositAmount: { gt: 0 },
              updatedAt: { lte: refundDueBefore },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, updatedAt: true },
          });
          for (const contract of dueContracts) {
            const added = await this.enqueueExecution(
              depositRefundDueTrigger,
              contract.id,
              `deposit_refund_due_${contract.id}`,
              { bypassBusinessHours: true, refundDays: 15, expiredAt: contract.updatedAt.toISOString() },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }
      // B. Metering Triggers (TRIG_METER_WINDOW_OPEN & TRIG_METER_OVERDUE_READ)
      if (this.isGroupEnabled('metering') && (vnDay === 25 || vnDay === 28)) {
        const triggerCode = vnDay === 25 ? 'TRIG_METER_WINDOW_OPEN' : 'TRIG_METER_OVERDUE_READ';
        const meterTrigger = await this.getEffectiveTriggerVersion(triggerCode);
        if (meterTrigger) {
          const activeHousing = await this.prisma.contract.findMany({
            where: {
              status: ContractStatus.ACTIVE,
              roomId: { not: null },
              isExecutionPaused: false,
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true },
          });
          for (const c of activeHousing) {
            const added = await this.enqueueExecution(
              meterTrigger,
              c.id,
              `meter_${vnDay === 25 ? 'open' : 'overdue'}_${periodMonth}`,
              { periodMonth, overdueDays: 3 },
              BusinessHoursFilter.scheduleExecutionTime(now, false, 5, 30),
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      // C. Services Warranty Expiry & Silent Acceptance (TRIG_WARRANTY_EXPIRY, TRIG_SILENT_ACCEPTANCE)
      if (this.isGroupEnabled('services')) {
        const silentAcceptanceTrigger = await this.getEffectiveTriggerVersion('TRIG_SILENT_ACCEPTANCE');
        if (silentAcceptanceTrigger) {
          const serviceCandidates = await this.prisma.contract.findMany({
            where: {
              status: { in: [ContractStatus.ACTIVE, ContractStatus.EXPIRED] },
              roomId: null,
              isExecutionPaused: false,
              endDate: { lte: now },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, endDate: true, termsParameters: true },
          });
          for (const c of serviceCandidates) {
            if (!c.endDate) continue;
            const params = (c.termsParameters as any) || {};
            const customHours = Number(params.silentAcceptanceHours);
            const acceptanceHours = Number.isFinite(customHours) && customHours > 0 ? customHours : 48;
            const acceptanceAt = new Date(new Date(c.endDate).getTime() + acceptanceHours * 3_600_000);
            if (acceptanceAt.getTime() > now.getTime()) continue;
            const added = await this.enqueueExecution(
              silentAcceptanceTrigger,
              c.id,
              `silent_acc_${c.id}`,
              {
                completedAt: new Date(c.endDate).toISOString(),
                acceptanceDays: acceptanceHours / 24,
                bypassBusinessHours: true,
              },
              acceptanceAt,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }

        const warrantyTrigger = await this.getEffectiveTriggerVersion('TRIG_WARRANTY_EXPIRY');
        if (warrantyTrigger) {
          const candidates = await this.prisma.contract.findMany({
            where: {
              status: { in: [ContractStatus.ACTIVE, ContractStatus.EXPIRED] },
              roomId: null,
              isExecutionPaused: false,
              endDate: { lte: now },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: { id: true, endDate: true, termsParameters: true },
          });
          for (const c of candidates) {
            const params = (c.termsParameters as any) || {};
            if (!params.warrantyPeriodMonths && !params.warrantyEndDate) continue;
            const added = await this.enqueueExecution(
              warrantyTrigger,
              c.id,
              `warranty_exp_${c.id}`,
              {
                warrantyMonths: Number(params.warrantyPeriodMonths || 3),
                retainedDepositAmount: Number(params.retainedDepositAmount || 0),
                bypassBusinessHours: true,
              },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      // D. Violation Appeal Window Expiry (TRIG_APPEAL_WINDOW_EXPIRE)
      if (this.isGroupEnabled('compliance')) {
        const appealExpTrigger = await this.getEffectiveTriggerVersion('TRIG_APPEAL_WINDOW_EXPIRE');
        if (appealExpTrigger) {
          const ago7d = new Date(now.getTime() - 7 * 86_400_000);
          const cases = await this.prisma.violationCase.findMany({
            where: {
              status: ViolationCaseStatus.REPORTED,
              occurredAt: { lte: ago7d },
            },
            orderBy: { id: 'asc' },
            take: DEFAULT_BATCH_SIZE,
            select: {
              id: true,
              contractId: true,
              appeals: { where: { status: AppealStatus.PENDING }, select: { id: true }, take: 1 },
            },
          });
          for (const vCase of cases) {
            if (vCase.appeals?.length) continue;
            const added = await this.enqueueExecution(
              appealExpTrigger,
              vCase.contractId,
              `appeal_exp_${vCase.id}`,
              { violationCaseId: vCase.id, bypassBusinessHours: true },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }

        // E. Contract PDF Integrity Verification (TRIG_INTEGRITY_TAMPER)
        const tamperTrigger = await this.getEffectiveTriggerVersion('TRIG_INTEGRITY_TAMPER');
        if (tamperTrigger) {
          const revisions = await this.prisma.contractRevision.findMany({
            where: {
              contract: { status: ContractStatus.ACTIVE, isExecutionPaused: false },
            },
            orderBy: { id: 'asc' },
            take: 50,
            select: {
              id: true,
              contractId: true,
              revisionNumber: true,
              renderedPdfHash: true,
              contract: { select: { files: { select: { id: true, hashContract: true }, take: 1 } } },
            },
          });
          for (const rev of revisions) {
            const actualHash = rev.contract?.files?.[0]?.hashContract;
            if (!actualHash || actualHash.toLowerCase() === rev.renderedPdfHash.toLowerCase()) {
              continue;
            }
            const added = await this.enqueueExecution(
              tamperTrigger,
              rev.contractId,
              `tamper_${rev.contractId}_${rev.revisionNumber}_${todayStr}`,
              {
                revisionNumber: rev.revisionNumber,
                expectedPdfHash: rev.renderedPdfHash,
                actualPdfHash: actualHash,
                bypassBusinessHours: true,
              },
              now,
            );
            if (added) scheduled++;
            else skipped++;
          }
        }
      }

      return { scheduled, skipped };
    } finally {
      this.runningGroups.delete('daily');
      await releaseRedisLock(this.redisService, lockKey, lockToken);
    }
  }

  /**
   * Chu kỳ tuần (Chủ nhật giờ VN):
   * - TRIG_PII_RETENTION_PURGE: xóa/ẩn danh CCCD sau 12 tháng thanh lý (chặn nếu có LegalHold / ViolationCase)
   */
  async runWeeklyScan(now = new Date(), force = false): Promise<ScannerSummary> {
    if (!this.isGroupEnabled('compliance')) return { scheduled: 0, skipped: 0 };
    const todayStr = this.getVnDateString(now);
    const weekday = this.getVnDayOfWeek(now);
    if (!force && (weekday !== 'Sun' || this.lastWeeklyRunDate === todayStr)) {
      return { scheduled: 0, skipped: 0 };
    }

    if (this.runningGroups.has('weekly')) return { scheduled: 0, skipped: 0 };
    const lockKey = `sh:lock:contract:trigger-scanner:weekly:${todayStr}`;
    const lockToken = await tryAcquireRedisLock(this.redisService, lockKey, 6 * 60 * 60);
    if (!lockToken) return { scheduled: 0, skipped: 0 };

    this.runningGroups.add('weekly');
    let scheduled = 0;
    let skipped = 0;

    try {
      const piiTrigger = await this.getEffectiveTriggerVersion('TRIG_PII_RETENTION_PURGE');
      if (piiTrigger) {
        const cutoff = new Date(now);
        cutoff.setMonth(cutoff.getMonth() - 12);
        const candidates = await this.prisma.contract.findMany({
          where: {
            status: { in: [ContractStatus.EXPIRED, ContractStatus.TERMINATED] },
            updatedAt: { lte: cutoff },
          },
          orderBy: { id: 'asc' },
          take: DEFAULT_BATCH_SIZE,
          select: { id: true, updatedAt: true },
        });
        for (const c of candidates) {
          const added = await this.enqueueExecution(
            piiTrigger,
            c.id,
            `pii_purge_${c.id}`,
            { retentionMonths: 12, bypassBusinessHours: true },
            now,
          );
          if (added) scheduled++;
          else skipped++;
        }
      }
      this.lastWeeklyRunDate = todayStr;
      return { scheduled, skipped };
    } finally {
      this.runningGroups.delete('weekly');
      await releaseRedisLock(this.redisService, lockKey, lockToken);
    }
  }
}
