import { Test, TestingModule } from '@nestjs/testing';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns } from '@app/common/constants/event.patterns';
import { TriggerHandlerRegistry } from './trigger-handler.registry';
import { MeterWindowOpenHandler } from './metering-billing/meter-window-open.handler';
import { MeterSpikeAlertHandler } from './metering-billing/meter-spike-alert.handler';
import { MeterOverdueReadHandler } from './metering-billing/meter-overdue-read.handler';
import { PaymentRemindHandler } from './metering-billing/payment-remind.handler';
import { PaymentSuccessHandler } from './metering-billing/payment-success.handler';
import { PaymentGraceExceedHandler } from './metering-billing/payment-grace-exceed.handler';

describe('Subphase 4.2: Metering & Billing Triggers (6 Triggers)', () => {
  let registry: TriggerHandlerRegistry;
  let meterWindowOpen: MeterWindowOpenHandler;
  let meterSpikeAlert: MeterSpikeAlertHandler;
  let meterOverdueRead: MeterOverdueReadHandler;
  let paymentRemind: PaymentRemindHandler;
  let paymentSuccess: PaymentSuccessHandler;
  let paymentGraceExceed: PaymentGraceExceedHandler;

  let mockTx: any;
  let mockOutbox: any;

  beforeEach(async () => {
    mockTx = {
      contract: {
        update: jest.fn().mockResolvedValue({ id: 'c-1' }),
      },
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TriggerHandlerRegistry,
        MeterWindowOpenHandler,
        MeterSpikeAlertHandler,
        MeterOverdueReadHandler,
        PaymentRemindHandler,
        PaymentSuccessHandler,
        PaymentGraceExceedHandler,
      ],
    }).compile();

    registry = module.get(TriggerHandlerRegistry);
    meterWindowOpen = module.get(MeterWindowOpenHandler);
    meterSpikeAlert = module.get(MeterSpikeAlertHandler);
    meterOverdueRead = module.get(MeterOverdueReadHandler);
    paymentRemind = module.get(PaymentRemindHandler);
    paymentSuccess = module.get(PaymentSuccessHandler);
    paymentGraceExceed = module.get(PaymentGraceExceedHandler);

    registry.register(meterWindowOpen);
    registry.register(meterSpikeAlert);
    registry.register(meterOverdueRead);
    registry.register(paymentRemind);
    registry.register(paymentSuccess);
    registry.register(paymentGraceExceed);
  });

  it('should register all 6 metering & billing handlers in the registry', () => {
    expect(registry.has('TRIG_METER_WINDOW_OPEN')).toBe(true);
    expect(registry.has('TRIG_METER_SPIKE_ALERT')).toBe(true);
    expect(registry.has('TRIG_METER_OVERDUE_READ')).toBe(true);
    expect(registry.has('TRIG_PAYMENT_REMIND')).toBe(true);
    expect(registry.has('TRIG_PAYMENT_SUCCESS')).toBe(true);
    expect(registry.has('TRIG_PAYMENT_GRACE_EXCEED')).toBe(true);
  });

  describe('TRIG_METER_WINDOW_OPEN', () => {
    it('should emit window opened event for periodic utility readings', async () => {
      const result = await meterWindowOpen.execute({
        executionId: 'exec-meter-open-1',
        contract: {
          id: 'c-1',
          contractNumber: 'CTR-METER',
          providerId: 'p-1',
          customerId: 'cust-1',
          roomId: 'r-101',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: { periodMonth: '2026-11' },
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('METER_WINDOW_OPENED');
      expect(result.resultPayload?.periodMonth).toBe('2026-11');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'metering.window_opened.v1',
          payload: expect.objectContaining({
            contractId: 'c-1',
            roomId: 'r-101',
            periodMonth: '2026-11',
          }),
        }),
      );
    });
  });

  describe('TRIG_METER_SPIKE_ALERT', () => {
    it('should emit spike alert when usage increases by 200% or more', async () => {
      const result = await meterSpikeAlert.execute({
        executionId: 'exec-spike-1',
        contract: {
          id: 'c-1',
          contractNumber: 'CTR-METER',
          providerId: 'p-1',
          customerId: 'cust-1',
          roomId: 'r-101',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {
          utilityType: 'ELECTRICITY',
          currentUsage: 350,
          averageUsage: 100, // 350% increase -> spike!
          thresholdPercent: 200,
        },
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('METER_SPIKE_ALERT_SENT');
      expect(result.resultPayload?.spikeDetected).toBe(true);
      expect(result.resultPayload?.spikeRatio).toBe(350);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'metering.spike_alert.v1',
          payload: expect.objectContaining({
            utilityType: 'ELECTRICITY',
            currentUsage: 350,
            averageUsage: 100,
            spikeRatio: 350,
          }),
        }),
      );
    });

    it('should not emit alert when usage is within normal bounds', async () => {
      const result = await meterSpikeAlert.execute({
        executionId: 'exec-spike-2',
        contract: { id: 'c-1', revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {
          utilityType: 'WATER',
          currentUsage: 25,
          averageUsage: 20, // 125% -> not a spike (threshold 200%)
          thresholdPercent: 200,
        },
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('NOOP_NO_SPIKE');
      expect(result.resultPayload?.spikeDetected).toBe(false);
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
    });
  });

  describe('TRIG_METER_OVERDUE_READ', () => {
    it('should emit overdue meter reading alert after 3 days', async () => {
      const result = await meterOverdueRead.execute({
        executionId: 'exec-overdue-read-1',
        contract: {
          id: 'c-1',
          contractNumber: 'CTR-METER',
          providerId: 'p-1',
          customerId: 'cust-1',
          roomId: 'r-101',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: { overdueDays: 3, utilityType: 'ELECTRICITY' },
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('METER_OVERDUE_ALERT_SENT');
      expect(result.resultPayload?.overdueAlerted).toBe(true);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'metering.overdue_reading.v1',
          payload: expect.objectContaining({
            overdueDays: 3,
            utilityType: 'ELECTRICITY',
          }),
        }),
      );
    });
  });

  describe('TRIG_PAYMENT_REMIND', () => {
    it('should emit payment reminder event before invoice due date', async () => {
      const result = await paymentRemind.execute({
        executionId: 'exec-remind-1',
        contract: {
          id: 'c-1',
          contractNumber: 'CTR-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {
          invoiceId: 'inv-100',
          dueDate: '2026-11-20',
          totalAmount: 3500000,
          daysBeforeDue: 3,
        },
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('PAYMENT_REMINDER_SENT');
      expect(result.resultPayload?.daysBeforeDue).toBe(3);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.payment_remind.v1',
          payload: expect.objectContaining({
            invoiceId: 'inv-100',
            totalAmount: 3500000,
            daysBeforeDue: 3,
          }),
        }),
      );
    });
  });

  describe('TRIG_PAYMENT_SUCCESS', () => {
    it('should transition contract from PENDING_PAYMENT to ACTIVE upon payment success', async () => {
      const now = new Date();
      const signedAt = new Date(now.getTime() - 30 * 60 * 1000);

      const result = await paymentSuccess.execute({
        executionId: 'exec-pay-succ-1',
        contract: {
          id: 'c-pay',
          status: ContractStatus.PENDING_PAYMENT,
          contractNumber: 'CTR-PAY',
          providerId: 'p-1',
          customerId: 'cust-1',
          roomId: 'r-101',
          signedAt,
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: { invoiceId: 'inv-prepay', amount: 5000000, paidAt: now.toISOString() },
        tx: mockTx,
        now,
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('PAYMENT_SUCCESS_RECONCILED');
      expect(result.resultPayload?.contractActivated).toBe(true);
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: ContractStatus.ACTIVE }),
        }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: ContractEventPatterns.ACTIVATED }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'billing.payment_reconciled.v1' }),
      );
    });

    it('should reconcile payment without status change if contract is already ACTIVE', async () => {
      const result = await paymentSuccess.execute({
        executionId: 'exec-pay-succ-2',
        contract: {
          id: 'c-active',
          status: ContractStatus.ACTIVE,
          contractNumber: 'CTR-ACTIVE',
          revision: 2,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: { invoiceId: 'inv-recurring-1', amount: 1500000 },
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('PAYMENT_SUCCESS_RECONCILED');
      expect(result.resultPayload?.contractActivated).toBe(false);
      expect(mockTx.contract.update).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.payment_reconciled.v1',
          payload: expect.objectContaining({ invoiceId: 'inv-recurring-1', amount: 1500000 }),
        }),
      );
    });
  });

  describe('TRIG_PAYMENT_GRACE_EXCEED', () => {
    it('should activate 10-day cure period and emit notice', async () => {
      const now = new Date('2026-11-01T08:00:00Z');

      const result = await paymentGraceExceed.execute({
        executionId: 'exec-grace-exceed-1',
        contract: {
          id: 'c-overdue',
          contractNumber: 'CTR-OVERDUE',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {
          invoiceId: 'inv-due-late',
          overdueAmount: 2000000,
          curePeriodDays: 10,
        },
        tx: mockTx,
        now,
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('CURE_PERIOD_ACTIVATED');
      expect(result.resultPayload?.curePeriodActivated).toBe(true);
      expect(result.resultPayload?.curePeriodDays).toBe(10);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.cure_period_activated.v1',
          payload: expect.objectContaining({
            invoiceId: 'inv-due-late',
            overdueAmount: 2000000,
            curePeriodDays: 10,
            cureDeadline: new Date('2026-11-11T08:00:00Z').toISOString(),
          }),
        }),
      );
    });
  });
});

