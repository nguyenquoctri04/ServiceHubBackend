import { AppealStatus, ViolationActionType } from '@prisma/client-contract';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { ProviderIdentityPatterns } from '@app/common';
import { CustomerViolationsService } from '../violations/customer.violations.service';

describe('CustomerViolationsService Closed-Loop humanOverride', () => {
  it('blocks provider fines in the dispute resolution API before writing an action', async () => {
    const prisma: any = {
      violationCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-provider-fine',
          contractId: 'contract-1',
          providerId: 'provider-1',
          status: 'REPORTED',
          description: 'Provider violation',
          violationRule: { id: 'rule-1', name: 'OTHER', targetType: 'PROVIDER' },
          contract: { id: 'contract-1', contractNumber: 'HD-1', customerId: 'customer-1', providerId: 'provider-1', status: 'ACTIVE', roomId: null, revision: 1 },
          appeals: [{ id: 'appeal-1', status: AppealStatus.APPROVED, finding: null, resolutionNote: null }],
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new CustomerViolationsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { send: jest.fn() } as any,
      { publishLocal: jest.fn() } as any,
      {} as any,
    );

    await expect(service.resolveAdminDispute({
      violationCaseId: 'case-provider-fine',
      adminId: 'admin-1',
      actionType: ViolationActionType.FINE,
      amount: 500000,
      reason: 'Provider chịu trách nhiệm',
    })).rejects.toThrow('Billing hiện chỉ hỗ trợ hóa đơn phạt khách hàng');

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('marks AI Dossier as HUMAN_ACCEPTED when Admin submits matching action & amount, and HUMAN_MODIFIED when changed', async () => {
    const updatedCalls: any[] = [];
    const mockPrisma: any = {
      violationCase: {
        findUnique: jest.fn(),
        update: jest.fn((args: any) => {
          updatedCalls.push(args);
          return Promise.resolve({ id: args.where.id });
        }),
      },
      violationAction: {
        create: jest.fn().mockResolvedValue({ id: 'act-1' }),
      },
      violationAppeal: {
        update: jest.fn().mockResolvedValue({ id: 'app-1' }),
      },
      legalHold: {
        count: jest.fn().mockResolvedValue(0),
      },
      documentVector: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
    };

    const mockOutbox: any = { publishLocal: jest.fn().mockResolvedValue(undefined) };
    const mockSecureRpc: any = { send: jest.fn().mockResolvedValue({ closed: true }) };
    const service = new CustomerViolationsService(
      mockPrisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockSecureRpc,
      mockOutbox,
      {} as any,
    );

    const makeCase = () => ({
      id: 'case-1',
      contractId: 'c-1',
      providerId: 'p-1',
      status: 'REPORTED',
      description: 'Vi phạm SLA',
      violationRule: { id: 'r-1', name: 'OTHER', targetType: 'CUSTOMER' },
      contract: { id: 'c-1', contractNumber: 'HD-1', customerId: 'cust-1', providerId: 'p-1', status: 'ACTIVE', roomId: null, revision: 1 },
      appeals: [{ id: 'app-1', status: AppealStatus.APPROVED, resolutionNote: null }],
      aiDossier: {
        caseId: 'case-1',
        dossierStatus: 'READY_FOR_REVIEW',
        settlement: {
          proposedByAi: {
            suggestedActionType: 'FINE',
            suggestedPenaltyAmount: 500000,
            suggestedRefundAmount: 0,
            rationale: 'Đề xuất phạt 500k',
          },
          humanOverride: {
            finalActionType: null,
            finalPenaltyAmount: null,
            overrideReason: null,
            reviewedBy: null,
            reviewedAt: null,
          },
        },
      },
    });

    mockPrisma.violationCase.findUnique.mockResolvedValue(makeCase());

    // 1. Matching action & amount -> HUMAN_ACCEPTED
    await service.resolveAdminDispute({
      violationCaseId: 'case-1',
      adminId: 'admin-1',
      actionType: ViolationActionType.FINE,
      amount: 500000,
      reason: 'Đồng ý mức phạt 500k theo đề xuất.',
    });

    const acceptedWrite = updatedCalls.pop();
    expect(acceptedWrite.data.aiAnalysisStatus).toBe('HUMAN_ACCEPTED');
    expect(acceptedWrite.data.aiDossier.dossierStatus).toBe('HUMAN_ACCEPTED');
    expect(acceptedWrite.data.aiDossier.settlement.humanOverride.finalPenaltyAmount).toBe(500000);
    expect(mockPrisma.documentVector.createMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.documentVector.createMany.mock.calls[0][0].data[0].docType).toBe('FEW_SHOT_DISPUTE');

    // 1b. Matching action & amount with active LegalHold -> skips FEW_SHOT_DISPUTE insertion
    mockPrisma.legalHold.count.mockResolvedValueOnce(1);
    mockPrisma.violationCase.findUnique.mockResolvedValue(makeCase());
    await service.resolveAdminDispute({
      violationCaseId: 'case-1',
      adminId: 'admin-1',
      actionType: ViolationActionType.FINE,
      amount: 500000,
      reason: 'Đồng ý mức phạt 500k dù có legal hold.',
    });
    expect(mockPrisma.documentVector.createMany).toHaveBeenCalledTimes(1);

    // 2. Modified amount -> HUMAN_MODIFIED (does not insert FEW_SHOT_DISPUTE)
    mockPrisma.violationCase.findUnique.mockResolvedValue(makeCase());
    await service.resolveAdminDispute({
      violationCaseId: 'case-1',
      adminId: 'admin-2',
      actionType: ViolationActionType.FINE,
      amount: 300000,
      reason: 'Giảm mức phạt xuống 300k.',
    });

    const modifiedWrite = updatedCalls.pop();
    expect(modifiedWrite.data.aiAnalysisStatus).toBe('HUMAN_MODIFIED');
    expect(modifiedWrite.data.aiDossier.dossierStatus).toBe('HUMAN_MODIFIED');
    expect(modifiedWrite.data.aiDossier.settlement.humanOverride.finalPenaltyAmount).toBe(300000);
    expect(modifiedWrite.data.aiDossier.settlement.humanOverride.reviewedBy).toBe('admin-2');
    expect(mockPrisma.documentVector.createMany).toHaveBeenCalledTimes(1);
  });

  it('forwards providerIdentityIds when resolving member names in listAdminViolationAppeals', async () => {
    const prisma: any = {
      violationAppeal: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'appeal-1',
            appellantId: 'cust-1',
            violationCase: {
              reportedBy: 'prov-ident-1',
              contract: { contractNumber: 'HD-1', customerId: 'cust-1', providerId: 'prov-1' },
            },
          },
        ]),
      },
    };
    const secureRpc: any = {
      send: jest.fn((_client: any, pattern: { cmd: string }) => {
        if (pattern.cmd === ProviderIdentityPatterns.GET_BY_ID) {
          return Promise.resolve({ id: 'prov-1', identityId: 'prov-ident-1' });
        }
        if (pattern.cmd === CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES) {
          return Promise.resolve({ 'cust-1': 'Nguyen Van A', 'prov-ident-1': 'Nha Cung Cap X' });
        }
        return Promise.resolve([
          { id: 'cust-1', email: 'cust@example.com' },
          { id: 'prov-ident-1', email: 'prov@example.com' },
        ]);
      }),
    };
    const service = new CustomerViolationsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      secureRpc,
      { publishLocal: jest.fn() } as any,
      {} as any,
    );

    const result = await service.listAdminViolationAppeals();

    expect(secureRpc.send).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: CustomerPatterns.GET_CONVERSATION_MEMBER_NAMES },
      {
        identityIds: ['prov-ident-1', 'cust-1'],
        providerIdentityIds: ['prov-ident-1'],
      },
    );
    expect(result[0].reporterName).toBe('Nha Cung Cap X');
    expect(result[0].appellantName).toBe('Nguyen Van A');
  });
});
