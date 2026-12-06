import { Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import { PrismaModule } from '../prisma/prisma.module';
import { ClauseTriggerEvaluatorService } from './evaluator/clause-trigger-evaluator.service';
import { PenaltyCapValidatorService } from './validators/penalty-cap-validator.service';
import { TriggerExecutionLedgerService } from './ledger/trigger-execution-ledger.service';
import { DisputeFreezeService } from './dispute/dispute-freeze.service';
import { CursorTriggerSchedulerWorker } from './scheduler/cursor-trigger-scheduler.worker';
import { TriggerScheduleScannerWorker } from './scheduler/trigger-schedule-scanner.worker';
import { TriggerEventsService } from './consumers/trigger-events.service';
import { TriggerEventsController } from './consumers/trigger-events.controller';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { InboxService } from '@app/common/reliability/inbox.service';
import { TriggerHandlerRegistry } from './handlers/trigger-handler.registry';
import { SERVICE_QUEUES, getRabbitMqClientOptions } from '@app/common';

// Subphase 4.1: Lifecycle Handlers
import { SignExpiryHandler } from './handlers/lifecycle/sign-expiry.handler';
import { ContractActivateHandler } from './handlers/lifecycle/contract-activate.handler';
import { PrepaymentExpiryHandler } from './handlers/lifecycle/prepayment-expiry.handler';
import { DepositCheckHandler } from './handlers/lifecycle/deposit-check.handler';
import { CheckinInspectionHandler } from './handlers/lifecycle/checkin-inspection.handler';
import { ExpiryNotice30DHandler } from './handlers/lifecycle/expiry-notice-30d.handler';
import { ExpiryNotice7DHandler } from './handlers/lifecycle/expiry-notice-7d.handler';
import { ContractExpireHandler } from './handlers/lifecycle/contract-expire.handler';
import { PostExpiryGraceHandler } from './handlers/lifecycle/post-expiry-grace.handler';
import { DepositRefundDueHandler } from './handlers/lifecycle/deposit-refund-due.handler';

// Subphase 4.2: Metering & Billing Handlers
import { MeterWindowOpenHandler } from './handlers/metering-billing/meter-window-open.handler';
import { MeterSpikeAlertHandler } from './handlers/metering-billing/meter-spike-alert.handler';
import { MeterOverdueReadHandler } from './handlers/metering-billing/meter-overdue-read.handler';
import { PaymentRemindHandler } from './handlers/metering-billing/payment-remind.handler';
import { PaymentSuccessHandler } from './handlers/metering-billing/payment-success.handler';
import { PaymentGraceExceedHandler } from './handlers/metering-billing/payment-grace-exceed.handler';

// Subphase 4.3: Services & Milestones Handlers
import { AppointmentRemindHandler } from './handlers/services/appointment-remind.handler';
import { LateCancellationHandler } from './handlers/services/late-cancellation.handler';
import { SilentAcceptanceHandler } from './handlers/services/silent-acceptance.handler';
import { WarrantyExpiryHandler } from './handlers/services/warranty-expiry.handler';
import { ChangeOrderExpiryHandler } from './handlers/services/change-order-expiry.handler';

// Subphase 4.4: Compliance & Platform Security Handlers
import { PaymentCriticalHandler } from './handlers/compliance-security/payment-critical.handler';
import { AppealWindowExpireHandler } from './handlers/compliance-security/appeal-window-expire.handler';
import { RestrictionAutoLiftHandler } from './handlers/compliance-security/restriction-auto-lift.handler';
import { AppealResolvedHandler } from './handlers/compliance-security/appeal-resolved.handler';
import { ComplianceWarnHandler } from './handlers/compliance-security/compliance-warn.handler';
import { ComplianceLockHandler } from './handlers/compliance-security/compliance-lock.handler';
import { PiiRetentionPurgeHandler } from './handlers/compliance-security/pii-retention-purge.handler';
import { IntegrityTamperHandler } from './handlers/compliance-security/integrity-tamper.handler';

@Module({
  imports: [
    PrismaModule,
    ClientsModule.registerAsync([
      {
        name: 'BILLING_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) =>
          getRabbitMqClientOptions(SERVICE_QUEUES.BILLING, configService.get<string>('RABBITMQ_URL')),
        inject: [ConfigService],
      },
    ]),
  ],
  controllers: [TriggerEventsController],
  providers: [
    ClauseTriggerEvaluatorService,
    PenaltyCapValidatorService,
    TriggerExecutionLedgerService,
    DisputeFreezeService,
    CursorTriggerSchedulerWorker,
    TriggerScheduleScannerWorker,
    TriggerEventsService,
    OutboxService,
    InboxService,
    TriggerHandlerRegistry,
    // Subphase 4.1 Handlers
    SignExpiryHandler,
    ContractActivateHandler,
    PrepaymentExpiryHandler,
    DepositCheckHandler,
    CheckinInspectionHandler,
    ExpiryNotice30DHandler,
    ExpiryNotice7DHandler,
    ContractExpireHandler,
    PostExpiryGraceHandler,
    DepositRefundDueHandler,
    // Subphase 4.2 Handlers
    MeterWindowOpenHandler,
    MeterSpikeAlertHandler,
    MeterOverdueReadHandler,
    PaymentRemindHandler,
    PaymentSuccessHandler,
    PaymentGraceExceedHandler,
    // Subphase 4.3 Handlers
    AppointmentRemindHandler,
    LateCancellationHandler,
    SilentAcceptanceHandler,
    WarrantyExpiryHandler,
    ChangeOrderExpiryHandler,
    // Subphase 4.4 Handlers
    PaymentCriticalHandler,
    AppealWindowExpireHandler,
    RestrictionAutoLiftHandler,
    AppealResolvedHandler,
    ComplianceWarnHandler,
    ComplianceLockHandler,
    PiiRetentionPurgeHandler,
    IntegrityTamperHandler,
  ],
  exports: [
    ClauseTriggerEvaluatorService,
    PenaltyCapValidatorService,
    TriggerExecutionLedgerService,
    DisputeFreezeService,
    CursorTriggerSchedulerWorker,
    TriggerScheduleScannerWorker,
    TriggerEventsService,
    TriggerHandlerRegistry,
  ],
})
export class TriggersModule implements OnModuleInit {
  constructor(
    private readonly registry: TriggerHandlerRegistry,
    // Subphase 4.1 Handlers
    private readonly signExpiry: SignExpiryHandler,
    private readonly contractActivate: ContractActivateHandler,
    private readonly prepaymentExpiry: PrepaymentExpiryHandler,
    private readonly depositCheck: DepositCheckHandler,
    private readonly checkinInspection: CheckinInspectionHandler,
    private readonly expiryNotice30d: ExpiryNotice30DHandler,
    private readonly expiryNotice7d: ExpiryNotice7DHandler,
    private readonly contractExpire: ContractExpireHandler,
    private readonly postExpiryGrace: PostExpiryGraceHandler,
    private readonly depositRefundDue: DepositRefundDueHandler,
    // Subphase 4.2 Handlers
    private readonly meterWindowOpen: MeterWindowOpenHandler,
    private readonly meterSpikeAlert: MeterSpikeAlertHandler,
    private readonly meterOverdueRead: MeterOverdueReadHandler,
    private readonly paymentRemind: PaymentRemindHandler,
    private readonly paymentSuccess: PaymentSuccessHandler,
    private readonly paymentGraceExceed: PaymentGraceExceedHandler,
    // Subphase 4.3 Handlers
    private readonly appointmentRemind: AppointmentRemindHandler,
    private readonly lateCancellation: LateCancellationHandler,
    private readonly silentAcceptance: SilentAcceptanceHandler,
    private readonly warrantyExpiry: WarrantyExpiryHandler,
    private readonly changeOrderExpiry: ChangeOrderExpiryHandler,
    // Subphase 4.4 Handlers
    private readonly paymentCritical: PaymentCriticalHandler,
    private readonly appealWindowExpire: AppealWindowExpireHandler,
    private readonly restrictionAutoLift: RestrictionAutoLiftHandler,
    private readonly appealResolved: AppealResolvedHandler,
    private readonly complianceWarn: ComplianceWarnHandler,
    private readonly complianceLock: ComplianceLockHandler,
    private readonly piiRetentionPurge: PiiRetentionPurgeHandler,
    private readonly integrityTamper: IntegrityTamperHandler,
  ) {}

  onModuleInit() {
    // Subphase 4.1
    this.registry.register(this.signExpiry);
    this.registry.register(this.contractActivate);
    this.registry.register(this.prepaymentExpiry);
    this.registry.register(this.depositCheck);
    this.registry.register(this.checkinInspection);
    this.registry.register(this.expiryNotice30d);
    this.registry.register(this.expiryNotice7d);
    this.registry.register(this.contractExpire);
    this.registry.register(this.postExpiryGrace);
    this.registry.register(this.depositRefundDue);

    // Subphase 4.2
    this.registry.register(this.meterWindowOpen);
    this.registry.register(this.meterSpikeAlert);
    this.registry.register(this.meterOverdueRead);
    this.registry.register(this.paymentRemind);
    this.registry.register(this.paymentSuccess);
    this.registry.register(this.paymentGraceExceed);

    // Subphase 4.3
    this.registry.register(this.appointmentRemind);
    this.registry.register(this.lateCancellation);
    this.registry.register(this.silentAcceptance);
    this.registry.register(this.warrantyExpiry);
    this.registry.register(this.changeOrderExpiry);

    // Subphase 4.4
    this.registry.register(this.paymentCritical);
    this.registry.register(this.appealWindowExpire);
    this.registry.register(this.restrictionAutoLift);
    this.registry.register(this.appealResolved);
    this.registry.register(this.complianceWarn);
    this.registry.register(this.complianceLock);
    this.registry.register(this.piiRetentionPurge);
    this.registry.register(this.integrityTamper);
  }
}
