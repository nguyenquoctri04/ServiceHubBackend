import { Test, TestingModule } from '@nestjs/testing';
import { ContractStatus } from '@prisma/client-contract';
import { ContractEventPatterns } from '@app/common/constants/event.patterns';
import { TriggerHandlerRegistry } from './trigger-handler.registry';
import { SignExpiryHandler } from './lifecycle/sign-expiry.handler';
import { ContractActivateHandler } from './lifecycle/contract-activate.handler';
import { PrepaymentExpiryHandler } from './lifecycle/prepayment-expiry.handler';
import { DepositCheckHandler } from './lifecycle/deposit-check.handler';
import { CheckinInspectionHandler } from './lifecycle/checkin-inspection.handler';
import { ExpiryNotice30DHandler } from './lifecycle/expiry-notice-30d.handler';
import { ExpiryNotice7DHandler } from './lifecycle/expiry-notice-7d.handler';
import { ContractExpireHandler } from './lifecycle/contract-expire.handler';
import { PostExpiryGraceHandler } from './lifecycle/post-expiry-grace.handler';
import { DepositRefundDueHandler } from './lifecycle/deposit-refund-due.handler';

describe('Subphase 4.1: Lifecycle & Signing Triggers (10 Triggers)', () => {
  let registry: TriggerHandlerRegistry;
  let signExpiry: SignExpiryHandler;
  let contractActivate: ContractActivateHandler;
  let prepaymentExpiry: PrepaymentExpiryHandler;
  let depositCheck: DepositCheckHandler;
  let checkinInspection: CheckinInspectionHandler;
  let expiryNotice30d: ExpiryNotice30DHandler;
  let expiryNotice7d: ExpiryNotice7DHandler;
  let contractExpire: ContractExpireHandler;
  let postExpiryGrace: PostExpiryGraceHandler;
  let depositRefundDue: DepositRefundDueHandler;

  let mockTx: any;
  let mockOutbox: any;

  beforeEach(async () => {
    mockTx = {
      contract: {
        update: jest.fn().mockResolvedValue({ id: 'c-1' }),
      },
      contractRevision: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'rev-1' }),
      },
      contractFile: {
        findFirst: jest.fn().mockResolvedValue({ hashContract: 'HASH-123', pdfUrl: 'https://cdn.example.com/c1.pdf' }),
      },
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TriggerHandlerRegistry,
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
      ],
    }).compile();

    registry = module.get(TriggerHandlerRegistry);
    signExpiry = module.get(SignExpiryHandler);
    contractActivate = module.get(ContractActivateHandler);
    prepaymentExpiry = module.get(PrepaymentExpiryHandler);
    depositCheck = module.get(DepositCheckHandler);
    checkinInspection = module.get(CheckinInspectionHandler);
    expiryNotice30d = module.get(ExpiryNotice30DHandler);
    expiryNotice7d = module.get(ExpiryNotice7DHandler);
    contractExpire = module.get(ContractExpireHandler);
    postExpiryGrace = module.get(PostExpiryGraceHandler);
    depositRefundDue = module.get(DepositRefundDueHandler);

    registry.register(signExpiry);
    registry.register(contractActivate);
    registry.register(prepaymentExpiry);
    registry.register(depositCheck);
    registry.register(checkinInspection);
    registry.register(expiryNotice30d);
    registry.register(expiryNotice7d);
    registry.register(contractExpire);
    registry.register(postExpiryGrace);
    registry.register(depositRefundDue);
  });

  it('should register all 10 lifecycle handlers in the registry', () => {
    expect(registry.getAllRegisteredCodes()).toHaveLength(10);
    expect(registry.has('TRIG_SIGN_EXPIRY')).toBe(true);
    expect(registry.has('TRIG_CONTRACT_ACTIVATE')).toBe(true);
    expect(registry.has('TRIG_PREPAYMENT_EXPIRY')).toBe(true);
    expect(registry.has('TRIG_DEPOSIT_CHECK')).toBe(true);
    expect(registry.has('TRIG_CHECKIN_INSPECTION_CONFIRM')).toBe(true);
    expect(registry.has('TRIG_EXPIRY_NOTICE_30D')).toBe(true);
    expect(registry.has('TRIG_EXPIRY_NOTICE_7D')).toBe(true);
    expect(registry.has('TRIG_CONTRACT_EXPIRE')).toBe(true);
    expect(registry.has('TRIG_POST_EXPIRY_GRACE')).toBe(true);
    expect(registry.has('TRIG_DEPOSIT_REFUND_DUE')).toBe(true);
  });

  describe('TRIG_SIGN_EXPIRY', () => {
    it('should send reminder when pending signature is within 48h - 7d', async () => {
      const now = new Date();
      const createdAt = new Date(now.getTime() - 48 * 3600 * 1000); // 48h ago

      const result = await signExpiry.execute({
        executionId: 'exec-1',
        contract: {
          id: 'c-1',
          createdAt,
          providerId: 'p-1',
          customerId: 'cust-1',
          contractNumber: 'CTR-001',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now,
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('SIGN_REMINDER_SENT');
      expect(mockTx.contract.update).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.sign_reminder.v1' }),
      );
    });

    it('should cancel contract and release room when pending signature exceeds 7 days', async () => {
      const now = new Date();
      const createdAt = new Date(now.getTime() - 8 * 24 * 3600 * 1000); // 8 days ago (>168h)

      const result = await signExpiry.execute({
        executionId: 'exec-2',
        contract: {
          id: 'c-1',
          createdAt,
          providerId: 'p-1',
          customerId: 'cust-1',
          contractNumber: 'CTR-001',
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now,
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('CANCELLED_SIGN_EXPIRY');
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: ContractStatus.CANCELLED }),
        }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: ContractEventPatterns.CANCELLED }),
      );
    });
  });

  describe('TRIG_CONTRACT_ACTIVATE', () => {
    it('should activate contract, create snapshot revision, and emit ACTIVATED event', async () => {
      const now = new Date();

      const result = await contractActivate.execute({
        executionId: 'exec-act-1',
        contract: {
          id: 'c-1',
          revision: 1,
          contractNumber: 'CTR-001',
          providerId: 'p-1',
          customerId: 'cust-1',
          roomId: 'r-1',
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now,
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('ACTIVATED_CONTRACT');
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: ContractStatus.ACTIVE }),
        }),
      );
      expect(mockTx.contractRevision.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contractId: 'c-1',
            renderedPdfHash: 'HASH-123',
          }),
        }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: ContractEventPatterns.ACTIVATED }),
      );
    });
  });

  describe('TRIG_PREPAYMENT_EXPIRY', () => {
    it('should cancel contract and emit prepayment expired event if still PENDING_PAYMENT', async () => {
      const now = new Date();

      const result = await prepaymentExpiry.execute({
        executionId: 'exec-prepay-1',
        contract: {
          id: 'c-prepay',
          status: ContractStatus.PENDING_PAYMENT,
          revision: 1,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now,
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('CANCELLED_PREPAYMENT_EXPIRED');
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: ContractStatus.CANCELLED }),
        }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          eventType: ContractEventPatterns.CANCELLED,
          payload: expect.objectContaining({ idempotencyKey: 'CANCEL_PREPAY_c-prepay' }),
        }),
      );
    });

    it('should no-op if contract is no longer in PENDING_PAYMENT', async () => {
      const result = await prepaymentExpiry.execute({
        executionId: 'exec-prepay-2',
        contract: {
          id: 'c-prepay',
          status: ContractStatus.ACTIVE,
          revision: 2,
        } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('NOOP_NOT_PENDING_PAYMENT');
      expect(mockTx.contract.update).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
    });
  });

  describe('TRIG_DEPOSIT_CHECK', () => {
    it('should emit deposit check reminder event', async () => {
      const result = await depositCheck.execute({
        executionId: 'exec-dep-1',
        contract: { id: 'c-dep', providerId: 'p-1', customerId: 'cust-1', contractNumber: 'CTR-DEP', revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('DEPOSIT_CHECK_REMINDER_SENT');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.deposit_check_reminder.v1' }),
      );
    });
  });

  describe('TRIG_CHECKIN_INSPECTION_CONFIRM', () => {
    it('should emit checkin confirmed event after 48h', async () => {
      const result = await checkinInspection.execute({
        executionId: 'exec-chk-1',
        contract: { id: 'c-chk', providerId: 'p-1', customerId: 'cust-1', roomId: 'r-1', revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('CHECKIN_AUTO_CONFIRMED');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.checkin_confirmed.v1' }),
      );
    });
  });

  describe('TRIG_EXPIRY_NOTICE_30D', () => {
    it('should emit 30-day expiry notice with renewal options', async () => {
      const result = await expiryNotice30d.execute({
        executionId: 'exec-exp30-1',
        contract: { id: 'c-exp', contractNumber: 'CTR-EXP', providerId: 'p-1', customerId: 'cust-1', endDate: new Date(), revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('EXPIRY_NOTICE_30D_SENT');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.expiry_notice_30d.v1' }),
      );
    });
  });

  describe('TRIG_EXPIRY_NOTICE_7D', () => {
    it('should emit 7-day move-out inspection checklist', async () => {
      const result = await expiryNotice7d.execute({
        executionId: 'exec-exp7-1',
        contract: { id: 'c-exp', contractNumber: 'CTR-EXP', providerId: 'p-1', customerId: 'cust-1', endDate: new Date(), revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('EXPIRY_NOTICE_7D_SENT');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.expiry_notice_7d.v1' }),
      );
    });
  });

  describe('TRIG_CONTRACT_EXPIRE', () => {
    it('should mark contract as EXPIRED and emit expired event', async () => {
      const result = await contractExpire.execute({
        executionId: 'exec-expire-1',
        contract: { id: 'c-exp-today', contractNumber: 'CTR-EXPIRED', providerId: 'p-1', customerId: 'cust-1', roomId: 'r-1', revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('CONTRACT_EXPIRED');
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: ContractStatus.EXPIRED }),
        }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.expired.v1' }),
      );
    });
  });

  describe('TRIG_POST_EXPIRY_GRACE', () => {
    it('should close post-expiry deposit claim window after 30 days', async () => {
      const result = await postExpiryGrace.execute({
        executionId: 'exec-grace-1',
        contract: { id: 'c-grace', contractNumber: 'CTR-GRACE', providerId: 'p-1', customerId: 'cust-1', revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('POST_EXPIRY_GRACE_CLOSED');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.post_expiry_grace_closed.v1' }),
      );
    });
  });

  describe('TRIG_DEPOSIT_REFUND_DUE', () => {
    it('should emit deposit refund due notification after 15 days of expiry', async () => {
      const result = await depositRefundDue.execute({
        executionId: 'exec-ref-1',
        contract: { id: 'c-ref', contractNumber: 'CTR-REFUND', providerId: 'p-1', customerId: 'cust-1', depositAmount: 5_000_000, revision: 1 } as any,
        triggerVersion: {} as any,
        inputSnapshot: {},
        tx: mockTx,
        now: new Date(),
        outboxService: mockOutbox,
      });

      expect(result.actionTaken).toBe('DEPOSIT_REFUND_REMINDER_SENT');
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'contract.deposit_refund_due.v1' }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({ eventType: 'billing.deposit_refund_requested.v1' }),
      );
    });
  });
});

