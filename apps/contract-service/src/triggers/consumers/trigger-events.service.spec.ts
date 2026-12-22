import { Test, TestingModule } from '@nestjs/testing';
import { TriggerEventsService, EventEnvelope } from './trigger-events.service';
import { PrismaService } from '../../prisma/prisma.service';
import { InboxService } from '@app/common/reliability/inbox.service';
import { OutboxService } from '@app/common/reliability/outbox.service';
import { DisputeFreezeService } from '../dispute/dispute-freeze.service';
import { TriggerExecutionLedgerService } from '../ledger/trigger-execution-ledger.service';
import { TriggerExecutionStatus } from '@prisma/client-contract';
import { ViolationEventPatterns } from '@app/common/constants/event.patterns';

describe('TriggerEventsService', () => {
  let service: TriggerEventsService;
  let mockPrisma: any;
  let mockInbox: any;
  let mockOutbox: any;
  let mockDisputeFreeze: any;
  let mockLedger: any;

  beforeEach(async () => {
    mockPrisma = {
      triggerDefinition: {
        findUnique: jest.fn(),
      },
      contract: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      violationRule: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'rule-auto-1' }),
      },
      violationCase: {
        create: jest.fn().mockResolvedValue({ id: 'case-auto-1' }),
      },
      $transaction: jest.fn(async (cb) => cb(mockPrisma)),
    };

    mockInbox = {
      claim: jest.fn().mockResolvedValue(true),
      markProcessed: jest.fn().mockResolvedValue(true),
      markFailed: jest.fn().mockResolvedValue(true),
    };

    mockOutbox = {
      publishLocal: jest.fn().mockResolvedValue(true),
    };

    mockDisputeFreeze = {
      isContractFrozen: jest.fn().mockResolvedValue(false),
      freezeContractTriggers: jest.fn().mockResolvedValue({ frozenExecutionsCount: 2 }),
      unfreezeContractTriggers: jest.fn().mockResolvedValue({ resumedExecutionsCount: 2 }),
    };

    mockLedger = {
      recordOrGetExecution: jest.fn().mockResolvedValue({
        execution: {
          id: 'exec-1',
          status: TriggerExecutionStatus.SCHEDULED,
        },
        isNew: true,
      }),
      transitionStatus: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TriggerEventsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: InboxService, useValue: mockInbox },
        { provide: OutboxService, useValue: mockOutbox },
        { provide: DisputeFreezeService, useValue: mockDisputeFreeze },
        { provide: TriggerExecutionLedgerService, useValue: mockLedger },
      ],
    }).compile();

    service = module.get<TriggerEventsService>(TriggerEventsService);
  });

  describe('handleInvoicePaid', () => {
    it('should ignore duplicate event if inboxService.claim returns false', async () => {
      mockInbox.claim.mockResolvedValue(false);

      const envelope: EventEnvelope<any> = {
        id: 'evt-dup',
        eventType: 'billing.invoice_paid.v1',
        source: 'billing-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-1', invoiceId: 'inv-1' },
      };

      await service.handleInvoicePaid(envelope);

      expect(mockInbox.claim).toHaveBeenCalled();
      expect(mockPrisma.triggerDefinition.findUnique).not.toHaveBeenCalled();
      expect(mockInbox.markProcessed).not.toHaveBeenCalled();
    });

    it('should skip trigger execution if contract is frozen under dispute', async () => {
      mockDisputeFreeze.isContractFrozen.mockResolvedValue(true);

      const envelope: EventEnvelope<any> = {
        id: 'evt-frozen',
        eventType: 'billing.invoice_paid.v1',
        source: 'billing-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-frozen', invoiceId: 'inv-1' },
      };

      await service.handleInvoicePaid(envelope);

      expect(mockDisputeFreeze.isContractFrozen).toHaveBeenCalledWith('cont-frozen');
      expect(mockLedger.recordOrGetExecution).not.toHaveBeenCalled();
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-invoice-paid-consumer', 'evt-frozen');
    });

    it('should record and execute TRIG_PAYMENT_SUCCESS on valid invoice payment', async () => {
      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-pay-success',
        code: 'TRIG_PAYMENT_SUCCESS',
        versions: [{ id: 'ver-1', status: 'EFFECTIVE' }],
      });

      const envelope: EventEnvelope<any> = {
        id: 'evt-paid-1',
        eventType: 'billing.invoice_paid.v1',
        source: 'billing-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-10', invoiceId: 'inv-100', amount: 5000000, isPrepayment: true },
      };

      await service.handleInvoicePaid(envelope);

      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerVersionId: 'ver-1',
          contractId: 'cont-10',
          idempotencyKey: 'idemp_paid_evt-paid-1',
          inputSnapshot: expect.objectContaining({ invoiceId: 'inv-100', isPrepayment: true }),
        }),
      );

      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-1',
        TriggerExecutionStatus.SUCCEEDED,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ invoiceId: 'inv-100' }),
        }),
      );

      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-invoice-paid-consumer', 'evt-paid-1');
    });
  });

  describe('handleContractActivated', () => {
    it('should record and execute TRIG_CONTRACT_ACTIVATE on contract.activated.v1', async () => {
      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-act',
        code: 'TRIG_CONTRACT_ACTIVATE',
        versions: [{ id: 'ver-act-1', status: 'EFFECTIVE' }],
      });

      const envelope: EventEnvelope<any> = {
        id: 'evt-act-1',
        eventType: 'contract.activated.v1',
        source: 'contract-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-99', contractNumber: 'CTR-2026-99', activatedAt: new Date().toISOString() },
      };

      await service.handleContractActivated(envelope);

      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerVersionId: 'ver-act-1',
          contractId: 'cont-99',
          idempotencyKey: 'idemp_act_evt-act-1',
        }),
      );

      expect(mockLedger.transitionStatus).toHaveBeenCalledWith(
        'exec-1',
        TriggerExecutionStatus.SUCCEEDED,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ contractNumber: 'CTR-2026-99' }),
        }),
      );

      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-contract-activated-consumer', 'evt-act-1');
    });
  });

  describe('handleInvoiceIssued', () => {
    it('should schedule 3-day and 1-day reminders within business hours', async () => {
      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-remind',
        code: 'TRIG_PAYMENT_REMIND',
        versions: [{ id: 'ver-remind', status: 'EFFECTIVE' }],
      });

      const futureDueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
      const envelope: EventEnvelope<any> = {
        id: 'evt-issued-1',
        eventType: 'billing.invoice_issued.v1',
        source: 'billing-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-10', invoiceId: 'inv-200', dueDate: futureDueDate, totalAmount: 3000000 },
      };

      await service.handleInvoiceIssued(envelope);

      // Should schedule both 3d and 1d reminders
      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledTimes(2);
      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          occurrenceKey: 'inv-200_remind_3d',
          nextAttemptAt: expect.any(Date),
        }),
      );
      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          occurrenceKey: 'inv-200_remind_1d',
          nextAttemptAt: expect.any(Date),
        }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-invoice-issued-consumer', 'evt-issued-1');
    });
  });

  describe('handleDisputeOpened and handleDisputeResolved', () => {
    it('should freeze contract triggers on dispute.opened event', async () => {
      const envelope: EventEnvelope<any> = {
        id: 'evt-disp-1',
        eventType: ViolationEventPatterns.CASE_CREATED,
        source: 'urn:servicehub:contract-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-99', reason: 'Tranh chấp tiền cọc', disputeId: 'disp-001' },
      };

      await service.handleDisputeOpened(envelope);

      expect(mockDisputeFreeze.freezeContractTriggers).toHaveBeenCalledWith(
        'cont-99',
        'Tranh chấp tiền cọc',
        'disp-001',
        'COMPLIANCE',
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-dispute-opened-consumer', 'evt-disp-1');
    });

    it('should unfreeze contract triggers on dispute.resolved event', async () => {
      const envelope: EventEnvelope<any> = {
        id: 'evt-disp-res-1',
        eventType: ViolationEventPatterns.APPEAL_RESOLVED,
        source: 'urn:servicehub:contract-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-99', resolvedBy: 'arbitrator@servicehub.vn', notes: 'Đã hòa giải', outcome: 'APPROVED', violationCaseId: 'vc-99' },
      };

      await service.handleDisputeResolved(envelope);

      expect(mockDisputeFreeze.unfreezeContractTriggers).toHaveBeenCalledWith(
        'cont-99',
        'arbitrator@servicehub.vn',
        'Đã hòa giải',
        'COMPLIANCE',
        'vc-99',
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-dispute-resolved-consumer', 'evt-disp-res-1');
    });
  });

  describe('handleServiceCompleted', () => {
    it('should schedule TRIG_SILENT_ACCEPTANCE after acceptance period', async () => {
      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-silent',
        code: 'TRIG_SILENT_ACCEPTANCE',
        versions: [{ id: 'ver-silent', status: 'EFFECTIVE' }],
      });

      const envelope: EventEnvelope<any> = {
        id: 'evt-srv-comp-1',
        eventType: 'contract.service_completed.v1',
        source: 'catalog-service',
        timestamp: new Date().toISOString(),
        payload: { contractId: 'cont-20', bookingId: 'book-999', completedAt: new Date().toISOString(), acceptanceDays: 2 },
      };

      await service.handleServiceCompleted(envelope);

      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerVersionId: 'ver-silent',
          contractId: 'cont-20',
          occurrenceKey: 'book-999_silent_acceptance',
          nextAttemptAt: expect.any(Date),
        }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(mockPrisma, 'trigger-service-completed-consumer', 'evt-srv-comp-1');
    });
  });

  describe('handleComplianceDocumentExpiring', () => {
    it('should schedule and execute TRIG_COMPLIANCE_WARN when document is expiring soon', async () => {
      mockPrisma.contract.findFirst.mockResolvedValue({
        id: 'cont-prov-1',
        contractNumber: 'HD-001',
        revision: 1,
      });

      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-comp-warn',
        code: 'TRIG_COMPLIANCE_WARN',
        versions: [{ id: 'ver-comp-warn-1', status: 'EFFECTIVE' }],
      });

      const envelope: EventEnvelope<any> = {
        id: 'evt-comp-warn-1',
        eventType: 'compliance.document_expiring.v1',
        source: 'identity-service',
        timestamp: new Date().toISOString(),
        payload: {
          providerId: 'prov-1',
          documentId: 'doc-123',
          documentType: 'BUSINESS_LICENSE',
          documentName: 'Giấy phép ĐKKD',
          documentNumber: 'GP-999',
          expiryDate: new Date(Date.now() + 10 * 86400000).toISOString(),
          daysRemaining: 10,
        },
      };

      await service.handleComplianceDocumentExpiring(envelope);

      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerCode: 'TRIG_COMPLIANCE_WARN',
          contractId: 'cont-prov-1',
        }),
      );
      // Identity is the only producer of document_expiring; Contract only consumes it.
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
      expect(mockLedger.transitionStatus).toHaveBeenNthCalledWith(
        1,
        'exec-1',
        TriggerExecutionStatus.EVALUATING,
        {},
        mockPrisma,
      );
      expect(mockLedger.transitionStatus).toHaveBeenNthCalledWith(
        2,
        'exec-1',
        TriggerExecutionStatus.SUCCEEDED,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ warned: true }),
        }),
        mockPrisma,
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(
        mockPrisma,
        'trigger-compliance-expiring-consumer',
        'evt-comp-warn-1',
      );
    });

    it('should ignore self-echoed compliance.document_expiring.v1 from contract-service outbox to avoid loop', async () => {
      const envelope: EventEnvelope<any> = {
        id: 'evt-self-echo',
        eventType: 'compliance.document_expiring.v1',
        source: 'urn:servicehub:contract-service',
        timestamp: new Date().toISOString(),
        payload: { providerId: 'prov-1', contractId: 'cont-prov-1' },
      };

      await service.handleComplianceDocumentExpiring(envelope);

      expect(mockLedger.recordOrGetExecution).not.toHaveBeenCalled();
      expect(mockOutbox.publishLocal).not.toHaveBeenCalled();
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(
        mockPrisma,
        'trigger-compliance-expiring-consumer',
        'evt-self-echo',
      );
    });
  });

  describe('handleComplianceDocumentExpired', () => {
    it('should transition to AWAITING_APPROVAL and create ViolationCase for human approval gate', async () => {
      mockPrisma.contract.findFirst.mockResolvedValue({
        id: 'cont-prov-2',
        contractNumber: 'HD-002',
        revision: 1,
      });

      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-comp-lock',
        code: 'TRIG_COMPLIANCE_LOCK',
        versions: [{ id: 'ver-comp-lock-1', status: 'EFFECTIVE' }],
      });

      const envelope: EventEnvelope<any> = {
        id: 'evt-comp-lock-1',
        eventType: 'compliance.document_expired.v1',
        source: 'identity-service',
        timestamp: new Date().toISOString(),
        payload: {
          providerId: 'prov-2',
          documentId: 'doc-456',
          documentType: 'TAX_CERTIFICATE',
          documentName: 'Chứng nhận MST',
          documentNumber: 'MST-888',
          expiryDate: new Date(Date.now() - 2 * 86400000).toISOString(),
          daysExpired: 2,
        },
      };

      await service.handleComplianceDocumentExpired(envelope);

      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerCode: 'TRIG_COMPLIANCE_LOCK',
          contractId: 'cont-prov-2',
        }),
      );
      expect(mockLedger.transitionStatus).toHaveBeenNthCalledWith(
        1,
        'exec-1',
        TriggerExecutionStatus.EVALUATING,
        {},
        mockPrisma,
      );
      expect(mockLedger.transitionStatus).toHaveBeenNthCalledWith(
        2,
        'exec-1',
        TriggerExecutionStatus.AWAITING_APPROVAL,
        expect.objectContaining({
          resultPayload: expect.objectContaining({ requiresApproval: true }),
        }),
        mockPrisma,
      );
      expect(mockPrisma.violationCase.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            contractId: 'cont-prov-2',
            providerId: 'prov-2',
            status: 'REPORTED',
            isAutoGenerated: true,
          }),
        }),
      );
      // AWAITING_APPROVAL is not proof that Identity has suspended the Provider.
      expect(mockOutbox.publishLocal).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'compliance.provider_locked.v1' }),
      );
      expect(mockOutbox.publishLocal).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({ eventType: 'trigger.awaiting_approval.v1' }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(
        mockPrisma,
        'trigger-compliance-expired-consumer',
        'evt-comp-lock-1',
      );
    });
  });

  describe('handleContractSigned & CloudEvents v2 support', () => {
    it('cancels pending TRIG_SIGN_EXPIRY when contract.signed.v1 arrives', async () => {
      mockPrisma.triggerExecution = {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };

      await service.handleContractSigned({
        specversion: '1.0',
        id: 'evt-signed-v2',
        type: 'contract.signed.v1',
        source: 'urn:servicehub:contract-service',
        aggregateid: 'cont-signed-1',
        data: { contractId: 'cont-signed-1', signedAt: '2026-12-22T00:00:00.000Z' },
      } as any);

      expect(mockPrisma.triggerExecution.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            contractId: 'cont-signed-1',
            status: TriggerExecutionStatus.SCHEDULED,
          }),
          data: expect.objectContaining({
            status: TriggerExecutionStatus.CANCELLED,
          }),
        }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(
        mockPrisma,
        'trigger-contract-signed-consumer',
        'evt-signed-v2',
      );
    });

    it('processes CloudEvents v2 envelope on handleInvoicePaid', async () => {
      mockPrisma.triggerDefinition.findUnique.mockResolvedValue({
        id: 'trig-pay-success',
        code: 'TRIG_PAYMENT_SUCCESS',
        versions: [{ id: 'ver-1', status: 'EFFECTIVE' }],
      });

      await service.handleInvoicePaid({
        specversion: '1.0',
        id: 'evt-paid-v2',
        type: 'billing.invoice_paid.v1',
        source: 'urn:servicehub:billing-service',
        orderingkey: 'Invoice:inv-v2',
        data: { contractId: 'cont-v2', invoiceId: 'inv-v2', amount: 1500000 },
      } as any);

      expect(mockLedger.recordOrGetExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          contractId: 'cont-v2',
          idempotencyKey: 'idemp_paid_evt-paid-v2',
        }),
      );
      expect(mockInbox.markProcessed).toHaveBeenCalledWith(
        mockPrisma,
        'trigger-invoice-paid-consumer',
        'evt-paid-v2',
      );
    });
  });
});
