import { Test, TestingModule } from '@nestjs/testing';
import { TriggerHandlerRegistry } from './trigger-handler.registry';
import { AppointmentRemindHandler } from './services/appointment-remind.handler';
import { LateCancellationHandler } from './services/late-cancellation.handler';
import { SilentAcceptanceHandler } from './services/silent-acceptance.handler';
import { WarrantyExpiryHandler } from './services/warranty-expiry.handler';
import { ChangeOrderExpiryHandler } from './services/change-order-expiry.handler';

describe('Subphase 4.3: Services, On-demand & Milestones Triggers (5 Triggers)', () => {
  let registry: TriggerHandlerRegistry;
  let appointmentRemind: AppointmentRemindHandler;
  let lateCancellation: LateCancellationHandler;
  let silentAcceptance: SilentAcceptanceHandler;
  let warrantyExpiry: WarrantyExpiryHandler;
  let changeOrderExpiry: ChangeOrderExpiryHandler;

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
        AppointmentRemindHandler,
        LateCancellationHandler,
        SilentAcceptanceHandler,
        WarrantyExpiryHandler,
        ChangeOrderExpiryHandler,
      ],
    }).compile();

    registry = module.get(TriggerHandlerRegistry);
    appointmentRemind = module.get(AppointmentRemindHandler);
    lateCancellation = module.get(LateCancellationHandler);
    silentAcceptance = module.get(SilentAcceptanceHandler);
    warrantyExpiry = module.get(WarrantyExpiryHandler);
    changeOrderExpiry = module.get(ChangeOrderExpiryHandler);

    registry.register(appointmentRemind);
    registry.register(lateCancellation);
    registry.register(silentAcceptance);
    registry.register(warrantyExpiry);
    registry.register(changeOrderExpiry);
  });

  it('should register all 5 services handlers in the registry', () => {
    expect(registry.has('TRIG_APPOINTMENT_REMIND')).toBe(true);
    expect(registry.has('TRIG_LATE_CANCELLATION')).toBe(true);
    expect(registry.has('TRIG_SILENT_ACCEPTANCE')).toBe(true);
    expect(registry.has('TRIG_WARRANTY_EXPIRY')).toBe(true);
    expect(registry.has('TRIG_CHANGE_ORDER_EXPIRY')).toBe(true);
  });

  describe('TRIG_APPOINTMENT_REMIND', () => {
    it('should emit appointment reminder event with technician and scheduled time', async () => {
      const result = await appointmentRemind.execute({
        executionId: 'exec-app-1',
        contract: {
          id: 'c-srv-1',
          contractNumber: 'CTR-SRV-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T08:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          serviceName: 'Bảo dưỡng điều hòa',
          technicianName: 'Nguyễn Văn Thợ',
          appointmentTime: '2026-11-15T08:00:00Z',
          hoursBefore: 24,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('APPOINTMENT_REMINDER_SENT');
      expect(result.resultPayload.hoursBefore).toBe(24);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'services.appointment_remind.v1',
          payload: expect.objectContaining({
            contractId: 'c-srv-1',
            serviceName: 'Bảo dưỡng điều hòa',
            technicianName: 'Nguyễn Văn Thợ',
            hoursBefore: 24,
          }),
        }),
      );
    });
  });

  describe('TRIG_LATE_CANCELLATION', () => {
    it('should be a NOOP when cancelled well in advance (>= 2 hours)', async () => {
      const result = await lateCancellation.execute({
        executionId: 'exec-cancel-ontime',
        contract: { id: 'c-srv-2', contractNumber: 'CTR-SRV-002', revision: 1 } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T06:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          cancelledAt: '2026-11-14T06:00:00Z',
          appointmentTime: '2026-11-14T10:00:00Z', // 4 hours in advance
          serviceValue: 1000000,
          isB2B: true,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('NOOP_CANCELLATION_ON_TIME');
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
    });

    it('should enforce 8% cap for B2B late cancellation under Article 301 Commercial Law 2005', async () => {
      const result = await lateCancellation.execute({
        executionId: 'exec-cancel-b2b',
        contract: {
          id: 'c-srv-3',
          contractNumber: 'CTR-SRV-003',
          providerId: 'p-1',
          customerId: 'b2b-client-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T09:30:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          cancelledAt: '2026-11-14T09:30:00Z',
          appointmentTime: '2026-11-14T10:00:00Z', // 30 minutes in advance (< 2h)
          serviceValue: 10000000, // 10,000,000 VND
          isB2B: true,
          penaltyRate: 15, // Contract attempted 15%, must be capped at 8%
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('B2B_LATE_PENALTY_APPLIED');
      expect(result.resultPayload.effectivePenaltyRate).toBe(8);
      expect(result.resultPayload.penaltyAmount).toBe(800000); // 8% of 10M

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.penalty_imposed.v1',
          payload: expect.objectContaining({
            effectivePenaltyRate: 8,
            penaltyAmount: 800000,
            legalBasis: expect.stringContaining('Điều 301 Luật Thương mại 2005'),
          }),
        }),
      );
    });

    it('should propose compensation without auto-deduction for B2C consumer under Article 25 Consumer Protection Law 2023', async () => {
      const result = await lateCancellation.execute({
        executionId: 'exec-cancel-b2c',
        contract: {
          id: 'c-srv-4',
          contractNumber: 'CTR-SRV-004',
          providerId: 'p-1',
          customerId: 'b2c-consumer-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T09:30:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          cancelledAt: '2026-11-14T09:30:00Z',
          appointmentTime: '2026-11-14T10:00:00Z', // 30 mins
          serviceValue: 500000,
          isB2B: false,
          compensationAmount: 50000, // 50k travel fee
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('B2C_COMPENSATION_PROPOSED');
      expect(result.resultPayload.autoDeducted).toBe(false);
      expect(result.resultPayload.compensationAmount).toBe(50000);

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.b2c_cancellation_compensation_proposed.v1',
          payload: expect.objectContaining({
            compensationAmount: 50000,
            legalBasis: expect.stringContaining('Điều 25 Luật Bảo vệ quyền lợi người tiêu dùng 2023'),
          }),
        }),
      );
    });
  });

  describe('TRIG_SILENT_ACCEPTANCE', () => {
    it('should auto-accept milestone after review window elapsed and trigger escrow release', async () => {
      const result = await silentAcceptance.execute({
        executionId: 'exec-silent-1',
        contract: {
          id: 'c-srv-5',
          contractNumber: 'CTR-SRV-005',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 2,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T10:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          acceptanceDays: 3,
          milestoneId: 'ms-phase-1',
          serviceName: 'Lắp đặt hệ thống camera',
          amountToRelease: 15000000,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('SILENT_ACCEPTANCE_CONFIRMED');
      expect(result.resultPayload.autoAccepted).toBe(true);
      expect(result.resultPayload.escrowReleased).toBe(true);

      // Verify contract auto-accepted event
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.service_auto_accepted.v1',
          payload: expect.objectContaining({
            contractId: 'c-srv-5',
            milestoneId: 'ms-phase-1',
          }),
        }),
      );

      // Verify escrow release event
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.escrow_release_requested.v1',
          payload: expect.objectContaining({
            contractId: 'c-srv-5',
            milestoneId: 'ms-phase-1',
            amountToRelease: 15000000,
          }),
        }),
      );
    });

    it('should respect custom termsParameters.silentAcceptanceHours when inputSnapshot omits acceptanceDays', async () => {
      const result = await silentAcceptance.execute({
        executionId: 'exec-silent-custom',
        contract: {
          id: 'c-srv-5b',
          contractNumber: 'CTR-SRV-005B',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
          termsParameters: {
            silentAcceptanceHours: 72,
          },
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T10:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          milestoneId: 'ms-phase-2',
          serviceName: 'Lắp đặt đường ống',
        },
      });

      expect(result.success).toBe(true);
      expect(result.resultPayload.acceptanceDays).toBe(3); // 72 hours / 24 = 3 days
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.service_auto_accepted.v1',
          payload: expect.objectContaining({
            acceptanceDays: 3,
            contractId: 'c-srv-5b',
          }),
        }),
      );
    });
  });

  describe('TRIG_WARRANTY_EXPIRY', () => {
    it('should close warranty and release retained warranty deposit if present', async () => {
      const result = await warrantyExpiry.execute({
        executionId: 'exec-warranty-1',
        contract: {
          id: 'c-srv-6',
          contractNumber: 'CTR-SRV-006',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T12:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          serviceName: 'Sửa chữa điện nước trọn gói',
          warrantyMonths: 6,
          retainedDepositAmount: 2000000,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('WARRANTY_EXPIRED_CLOSED');
      expect(result.resultPayload.warrantyClosed).toBe(true);
      expect(result.resultPayload.retainedDepositReleased).toBe(true);

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.warranty_expired.v1',
          payload: expect.objectContaining({
            warrantyMonths: 6,
          }),
        }),
      );

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.warranty_deposit_released.v1',
          payload: expect.objectContaining({
            retainedDepositAmount: 2000000,
          }),
        }),
      );
    });

    it('should close warranty without deposit release event when retained amount is zero', async () => {
      const result = await warrantyExpiry.execute({
        executionId: 'exec-warranty-2',
        contract: {
          id: 'c-srv-7',
          contractNumber: 'CTR-SRV-007',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T12:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          serviceName: 'Dịch vụ dọn dẹp vệ sinh',
          warrantyMonths: 0,
          retainedDepositAmount: 0,
        },
      });

      expect(result.success).toBe(true);
      expect(result.resultPayload.retainedDepositReleased).toBe(false);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.warranty_expired.v1',
        }),
      );
      expect(mockOutbox.publishLocal).not.toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'billing.warranty_deposit_released.v1',
        }),
      );
    });

    it('should respect custom termsParameters.warrantyPeriodMonths when inputSnapshot omits warrantyMonths', async () => {
      const result = await warrantyExpiry.execute({
        executionId: 'exec-warranty-custom',
        contract: {
          id: 'c-srv-8',
          contractNumber: 'CTR-SRV-008',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
          termsParameters: {
            warrantyPeriodMonths: 12,
          },
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T12:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          serviceName: 'Lắp đặt hệ thống điện lạnh thông minh',
        },
      });

      expect(result.success).toBe(true);
      expect(result.resultPayload.warrantyMonths).toBe(12);
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.warranty_expired.v1',
          payload: expect.objectContaining({
            contractId: 'c-srv-8',
            warrantyMonths: 12,
          }),
        }),
      );
    });
  });

  describe('TRIG_CHANGE_ORDER_EXPIRY', () => {
    it('should auto-cancel change order when client approval window expires (24h)', async () => {
      const result = await changeOrderExpiry.execute({
        executionId: 'exec-change-order-1',
        contract: {
          id: 'c-srv-8',
          contractNumber: 'CTR-SRV-008',
          providerId: 'p-1',
          customerId: 'cust-1',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        tx: mockTx,
        now: new Date('2026-11-14T14:00:00Z'),
        outboxService: mockOutbox,
        inputSnapshot: {
          changeOrderId: 'co-part-999',
          description: 'Thay thế dây đồng và nạp gas bổ sung',
          proposedAmount: 650000,
        },
      });

      expect(result.success).toBe(true);
      expect(result.actionTaken).toBe('CHANGE_ORDER_AUTO_CANCELLED');
      expect(result.resultPayload.changeOrderId).toBe('co-part-999');
      expect(result.resultPayload.cancelled).toBe(true);

      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: 'contract.change_order_cancelled.v1',
          payload: expect.objectContaining({
            changeOrderId: 'co-part-999',
            proposedAmount: 650000,
          }),
        }),
      );
    });
  });
});
