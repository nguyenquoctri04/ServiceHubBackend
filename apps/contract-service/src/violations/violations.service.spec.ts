import { ViolationsService } from './violations.service';

describe('ViolationsService.findByProvider', () => {
  const makeService = () => {
    const prisma = {
      violationCase: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'case-1',
          contractId: 'contract-1',
          reportedBy: 'provider-user-1',
          status: 'REPORTED',
          description: 'Mô tả vi phạm',
          occurredAt: new Date('2026-08-01T00:00:00.000Z'),
          violationRule: { name: 'OTHER' },
          contract: { contractNumber: 'HD-001' },
          actions: [],
          appeals: [],
          evidence: [{ id: 'ev-1', fileUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg' }],
        }]),
      },
    };
    return { service: new ViolationsService(prisma as any, {} as any, {} as any, {} as any), prisma };
  };

  it('does not expose reporter identity and derives permissions from the active actor', async () => {
    const { service } = makeService();

    const [caseForReporter] = await service.findByProvider('provider-1', 'provider-user-1');
    const [caseForOpponent] = await service.findByProvider('provider-1', 'customer-user-1');

    expect(caseForReporter).not.toHaveProperty('reportedBy');
    expect(caseForReporter).toMatchObject({
      reportView: 'REPORTED_BY_ME',
      canProviderProcess: true,
      canProviderAppeal: false,
      evidence: [{ id: 'ev-1', fileUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg' }],
    });
    expect(caseForOpponent).toMatchObject({
      reportView: 'REPORTED_AGAINST_ME',
      canProviderProcess: false,
      canProviderAppeal: true,
    });
  });

  it('creates a violation report with evidence and sends notification', async () => {
    const mockContract = { id: 'contract-1', customerId: 'customer-1', status: 'ACTIVE' };
    const mockRule = { id: 'rule-1', name: 'NOISE_DISTURBANCE' };
    const mockViolation = {
      id: 'case-new',
      contractId: 'contract-1',
      evidence: [{ id: 'ev-1', fileUrl: 'https://res.cloudinary.com/demo/image/upload/proof.jpg' }],
    };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
      violationRule: { findFirst: jest.fn().mockResolvedValue(mockRule) },
      violationCase: { create: jest.fn().mockResolvedValue(mockViolation) },
    };
    const secureRpc = { send: jest.fn().mockResolvedValue({ success: true }) };
    const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, {} as any);

    const result = await service.createReport({
      providerId: 'provider-1',
      contractId: 'contract-1',
      reportedBy: 'provider-user-1',
      description: 'Loud noise late at night',
      violationType: 'NOISE_DISTURBANCE',
      evidenceUrls: ['https://res.cloudinary.com/demo/image/upload/proof.jpg'],
    });

    expect(prisma.violationCase.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          contractId: 'contract-1',
          evidence: {
            create: [{ fileUrl: 'https://res.cloudinary.com/demo/image/upload/proof.jpg' }],
          },
        }),
      }),
    );
    expect(result).toEqual(mockViolation);
  });

  it('creates violation even if notification dispatch fails', async () => {
    const mockContract = { id: 'contract-1', customerId: 'customer-1', status: 'ACTIVE' };
    const mockRule = { id: 'rule-1', name: 'NOISE_DISTURBANCE' };
    const mockViolation = { id: 'case-notif-fail', contractId: 'contract-1' };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
      violationRule: { findFirst: jest.fn().mockResolvedValue(mockRule) },
      violationCase: { create: jest.fn().mockResolvedValue(mockViolation) },
    };
    const secureRpc = { send: jest.fn().mockRejectedValue(new Error('Notification service unavailable')) };
    const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, {} as any);

    const result = await service.createReport({
      providerId: 'provider-1',
      contractId: 'contract-1',
      reportedBy: 'provider-user-1',
      description: 'Loud noise late at night',
      violationType: 'NOISE_DISTURBANCE',
    });

    expect(result).toEqual(mockViolation);
  });

  it('allows creation for EXPIRED contract within 3 days', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const mockContract = {
      id: 'contract-expired-valid',
      customerId: 'customer-1',
      status: 'EXPIRED',
      endDate: twoDaysAgo,
    };
    const mockRule = { id: 'rule-1', name: 'PROPERTY_DAMAGE' };
    const mockViolation = { id: 'case-exp', contractId: 'contract-expired-valid' };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
      violationRule: { findFirst: jest.fn().mockResolvedValue(mockRule) },
      violationCase: { create: jest.fn().mockResolvedValue(mockViolation) },
    };
    const secureRpc = { send: jest.fn().mockResolvedValue({ success: true }) };
    const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, {} as any);

    const result = await service.createReport({
      providerId: 'provider-1',
      contractId: 'contract-expired-valid',
      reportedBy: 'provider-user-1',
      description: 'Hư hỏng tài sản khi trả phòng',
      violationType: 'PROPERTY_DAMAGE',
    });

    expect(result).toEqual(mockViolation);
  });

  it('rejects creation for DRAFT or CANCELLED contract', async () => {
    const mockContract = { id: 'contract-draft', customerId: 'customer-1', status: 'DRAFT' };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
    };
    const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

    await expect(
      service.createReport({
        providerId: 'provider-1',
        contractId: 'contract-draft',
        reportedBy: 'provider-user-1',
        description: 'Testing draft',
      }),
    ).rejects.toThrow();
  });

  it('rejects creation for EXPIRED contract older than 3 days', async () => {
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    const mockContract = {
      id: 'contract-old',
      customerId: 'customer-1',
      status: 'EXPIRED',
      endDate: fourDaysAgo,
    };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
    };
    const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

    await expect(
      service.createReport({
        providerId: 'provider-1',
        contractId: 'contract-old',
        reportedBy: 'provider-user-1',
        description: 'Testing expired over 3 days',
      }),
    ).rejects.toThrow();
  });

  it('rejects creation when evidenceUrls exceed 5 items', async () => {
    const mockContract = { id: 'contract-1', customerId: 'customer-1', status: 'ACTIVE' };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
    };
    const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

    await expect(
      service.createReport({
        providerId: 'provider-1',
        contractId: 'contract-1',
        reportedBy: 'provider-user-1',
        description: 'Testing limit',
        evidenceUrls: [
          'https://res.cloudinary.com/demo/1.jpg',
          'https://res.cloudinary.com/demo/2.jpg',
          'https://res.cloudinary.com/demo/3.jpg',
          'https://res.cloudinary.com/demo/4.jpg',
          'https://res.cloudinary.com/demo/5.jpg',
          'https://res.cloudinary.com/demo/6.jpg',
        ],
      }),
    ).rejects.toThrow();
  });

  it('rejects creation when evidenceUrls contain untrusted or malicious domains', async () => {
    const mockContract = { id: 'contract-1', customerId: 'customer-1', status: 'ACTIVE' };
    const prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
    };
    const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

    await expect(
      service.createReport({
        providerId: 'provider-1',
        contractId: 'contract-1',
        reportedBy: 'provider-user-1',
        description: 'Testing SSRF attempt',
        evidenceUrls: ['http://169.254.169.254/latest/meta-data/'],
      }),
    ).rejects.toThrow();
  });

  describe('Phase 5: Human Gate & Invariant Guards', () => {
    it('blocks SYSTEM actor from executing TERMINATE_CONTRACT with 403 Forbidden', async () => {
      const service = new ViolationsService({} as any, {} as any, {} as any, {} as any);

      await expect(
        service.handleAction({
          providerId: 'provider-1',
          violationCaseId: 'vc-1',
          actionType: 'TERMINATE_CONTRACT',
          description: 'Automated termination attempt',
          performedBy: 'SYSTEM',
          resolveViolation: false,
        }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          statusCode: 403,
          message: expect.stringContaining('Human Gate Invariant'),
        }),
      });
    });

    it('blocks SYSTEM actor from executing FINE or RESTRICT with 403 Forbidden', async () => {
      const service = new ViolationsService({} as any, {} as any, {} as any, {} as any);

      await expect(
        service.handleAction({
          providerId: 'provider-1',
          violationCaseId: 'vc-1',
          actionType: 'FINE',
          description: 'Automated fine attempt',
          performedBy: 'SYSTEM',
          resolveViolation: false,
          amount: 200000,
        }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 403 }),
      });

      await expect(
        service.handleAction({
          providerId: 'provider-1',
          violationCaseId: 'vc-1',
          actionType: 'RESTRICT',
          description: 'Automated restriction attempt',
          performedBy: 'SYSTEM',
          resolveViolation: false,
        }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 403 }),
      });
    });

    it('blocks SYSTEM actor from unilaterally resolving violation with 403 Forbidden', async () => {
      const service = new ViolationsService({} as any, {} as any, {} as any, {} as any);

      await expect(
        service.handleAction({
          providerId: 'provider-1',
          violationCaseId: 'vc-1',
          actionType: 'WARNING',
          description: 'Automated warning',
          performedBy: 'SYSTEM',
          resolveViolation: true,
        }),
      ).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 403 }),
      });
    });

    it('allows human Provider to execute TERMINATE_CONTRACT and resolve auto-generated violation', async () => {
      const mockViolation = {
        id: 'vc-auto-1',
        contractId: 'contract-1',
        providerId: 'provider-1',
        isAutoGenerated: true,
        status: 'REPORTED',
        contract: {
          id: 'contract-1',
          customerId: 'customer-1',
          status: 'ACTIVE',
          contractNumber: 'CTR-001',
          roomId: 'r-1',
          revision: 1,
        },
      };

      const mockTx = {
        violationCase: {
          findFirst: jest.fn().mockResolvedValue(mockViolation),
          update: jest.fn().mockResolvedValue({ id: 'vc-auto-1', status: 'RESOLVED' }),
        },
        violationAction: {
          create: jest.fn().mockResolvedValue({ id: 'act-1' }),
        },
        contract: {
          update: jest.fn().mockResolvedValue({
            id: 'contract-1',
            status: 'TERMINATED',
            contractNumber: 'CTR-001',
            roomId: 'r-1',
            revision: 2,
          }),
        },
      };

      const prisma = {
        $transaction: jest.fn(async (cb) => cb(mockTx)),
      };
      const secureRpc = { send: jest.fn().mockResolvedValue({ success: true }) };
      const outboxService = { publishLocal: jest.fn().mockResolvedValue(true) };

      const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, outboxService as any);

      const result = await service.handleAction({
        providerId: 'provider-1',
        violationCaseId: 'vc-auto-1',
        actionType: 'TERMINATE_CONTRACT',
        description: 'Chấm dứt hợp đồng do hết thời hạn khắc phục nợ cước 3 ngày.',
        performedBy: 'provider-user-human',
        resolveViolation: true,
      });

      expect(result.success).toBe(true);
      expect(result.terminated).toBe(true);
      expect(mockTx.contract.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'contract-1' },
          data: expect.objectContaining({ status: 'TERMINATED' }),
        }),
      );
      expect(mockTx.violationCase.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'vc-auto-1' },
          data: expect.objectContaining({ status: 'RESOLVED' }),
        }),
      );
      expect(outboxService.publishLocal).toHaveBeenCalled();
    });

    it('allows human to execute RESTRICT and creates Restriction with PLATFORM scope for auto-generated compliance cases', async () => {
      const mockViolation = {
        id: 'vc-comp-1',
        contractId: 'contract-1',
        providerId: 'provider-1',
        isAutoGenerated: true,
        triggerExecutionId: 'exec-comp-1',
        status: 'REPORTED',
        contract: {
          id: 'contract-1',
          customerId: 'customer-1',
          status: 'ACTIVE',
          contractNumber: 'CTR-001',
          roomId: 'r-1',
          revision: 1,
        },
        violationRule: { targetType: 'PROVIDER', name: 'COMPLIANCE_DOCUMENT_EXPIRED' },
      };

      const mockTx = {
        violationCase: {
          findFirst: jest.fn().mockResolvedValue(mockViolation),
          update: jest.fn().mockResolvedValue({ id: 'vc-comp-1', status: 'RESOLVED' }),
        },
        violationAction: {
          create: jest.fn().mockResolvedValue({ id: 'act-rest-1' }),
        },
        restriction: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'rest-1' }),
        },
        triggerExecution: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      const prisma = {
        $transaction: jest.fn(async (cb) => cb(mockTx)),
      };
      const secureRpc = { send: jest.fn().mockResolvedValue({ success: true }) };
      const outboxService = { publishLocal: jest.fn().mockResolvedValue(true) };

      const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, outboxService as any);

      const result = await service.handleAction({
        providerId: 'provider-1',
        violationCaseId: 'vc-comp-1',
        actionType: 'RESTRICT',
        description: 'Tạm khóa quyền do giấy phép hết hạn',
        performedBy: 'admin-human-1',
        resolveViolation: true,
      });

      expect(result.success).toBe(true);
      expect(mockTx.restriction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            providerId: 'provider-1',
            scopeType: 'PLATFORM',
            customerId: null,
            reason: 'Tạm khóa quyền do giấy phép hết hạn',
          }),
        }),
      );
      expect(mockTx.triggerExecution.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'exec-comp-1', status: 'AWAITING_APPROVAL' },
          data: expect.objectContaining({ status: 'SUCCEEDED' }),
        }),
      );
      expect(mockTx.violationCase.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'vc-comp-1' },
          data: expect.objectContaining({ status: 'RESOLVED' }),
        }),
      );
    });

    it('deduplicates identical violation actions submitted within 10 seconds', async () => {
      const mockViolation = {
        id: 'vc-dup-1',
        contractId: 'contract-1',
        providerId: 'provider-1',
        isAutoGenerated: false,
        status: 'REPORTED',
        contract: {
          id: 'contract-1',
          customerId: 'customer-1',
          status: 'ACTIVE',
          contractNumber: 'CTR-001',
          roomId: 'r-1',
          revision: 1,
        },
      };
      const existingAction = { id: 'act-existing', actionType: 'WARNING', reason: 'Nhắc nhở lần 1' };
      const mockTx = {
        violationCase: { findFirst: jest.fn().mockResolvedValue(mockViolation) },
        violationAction: {
          findFirst: jest.fn().mockResolvedValue(existingAction),
          create: jest.fn(),
        },
      };
      const prisma = { $transaction: jest.fn(async (cb) => cb(mockTx)) };
      const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

      const result: any = await service.handleAction({
        providerId: 'provider-1',
        violationCaseId: 'vc-dup-1',
        actionType: 'WARNING',
        description: 'Nhắc nhở lần 1',
        performedBy: 'provider-user-1',
        resolveViolation: false,
      });

      expect(result.deduplicated).toBe(true);
      expect(result.action).toEqual(existingAction);
      expect(mockTx.violationAction.create).not.toHaveBeenCalled();
    });
  });

  describe('Phase 5: Auto-generated Violation Reports', () => {
    it('creates auto-generated violation report with Cure Period notification for customer and review alert for provider', async () => {
      const mockContract = {
        id: 'contract-1',
        customerId: 'customer-1',
        status: 'ACTIVE',
        contractNumber: 'CTR-AUTO-001',
      };
      const mockRule = { id: 'rule-debt-1', name: 'OVERDUE_PAYMENT_CRITICAL' };
      const mockViolation = {
        id: 'case-auto-1',
        contractId: 'contract-1',
        isAutoGenerated: true,
        triggerExecutionId: 'exec-auto-100',
        status: 'REPORTED',
      };

      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
        violationCase: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue(mockViolation),
        },
        violationRule: { findFirst: jest.fn().mockResolvedValue(mockRule) },
      };

      const secureRpc = { send: jest.fn().mockResolvedValue({ success: true }) };
      const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, {} as any);

      const result = await service.createReport({
        providerId: 'provider-1',
        contractId: 'contract-1',
        reportedBy: 'SYSTEM',
        description: 'Nợ cước quá hạn nghiêm trọng 16 ngày (Hóa đơn: INV-999).',
        violationType: 'OVERDUE_PAYMENT_CRITICAL',
        isAutoGenerated: true,
        triggerExecutionId: 'exec-auto-100',
      });

      expect(result).toEqual(mockViolation);
      expect(prisma.violationCase.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isAutoGenerated: true,
            triggerExecutionId: 'exec-auto-100',
            status: 'REPORTED',
          }),
        }),
      );

      // Verify notification sent to Customer (3-day cure period) and Provider (Human Gate review)
      expect(secureRpc.send).toHaveBeenCalledTimes(2);
      expect(secureRpc.send).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          userId: 'customer-1',
          title: expect.stringContaining('Cảnh báo thời hạn khắc phục nợ cước (3 ngày)'),
        }),
      );
      expect(secureRpc.send).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          userId: 'provider-1',
          title: expect.stringContaining('Nợ cước quá hạn nghiêm trọng - Đề xuất xử lý'),
        }),
      );
    });

    it('returns existing auto-generated case without duplication (Idempotent)', async () => {
      const mockContract = { id: 'contract-1', customerId: 'customer-1', status: 'ACTIVE' };
      const existingCase = {
        id: 'existing-auto-case',
        contractId: 'contract-1',
        isAutoGenerated: true,
        triggerExecutionId: 'exec-auto-100',
        status: 'REPORTED',
      };

      const prisma = {
        contract: { findFirst: jest.fn().mockResolvedValue(mockContract) },
        violationCase: {
          findFirst: jest.fn().mockResolvedValue(existingCase),
          create: jest.fn(),
        },
      };

      const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

      const result = await service.createReport({
        providerId: 'provider-1',
        contractId: 'contract-1',
        reportedBy: 'SYSTEM',
        description: 'Duplicate trigger event',
        isAutoGenerated: true,
        triggerExecutionId: 'exec-auto-100',
      });

      expect(result).toEqual(existingCase);
      expect(prisma.violationCase.create).not.toHaveBeenCalled();
    });
  });

  describe('ViolationsService.countByProvider', () => {
    it('counts total violations using count when no type is provided', async () => {
      const prisma = {
        violationCase: {
          count: jest.fn().mockResolvedValue(6),
        },
      };
      const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

      const count = await service.countByProvider('provider-1', 'REPORTED');
      expect(count).toBe(6);
      expect(prisma.violationCase.count).toHaveBeenCalledWith({
        where: { providerId: 'provider-1', status: 'REPORTED' },
      });
    });

    it('differentiates REPORTED_BY_ME vs REPORTED_AGAINST_ME when type is specified', async () => {
      const mockCases = [
        {
          id: 'case-1',
          reportedBy: 'actor-1',
          isAutoGenerated: false,
          violationRule: { targetType: 'CUSTOMER' },
        },
        {
          id: 'case-2',
          reportedBy: 'SYSTEM',
          isAutoGenerated: true,
          violationRule: { targetType: 'CUSTOMER' },
        },
        {
          id: 'case-3',
          reportedBy: 'customer-1',
          isAutoGenerated: false,
          violationRule: { targetType: 'PROVIDER' },
        },
      ];

      const prisma = {
        violationCase: {
          findMany: jest.fn().mockResolvedValue(mockCases),
        },
      };
      const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

      const byMe = await service.countByProvider('provider-1', 'REPORTED', 'REPORTED_BY_ME', 'actor-1');
      const againstMe = await service.countByProvider('provider-1', 'REPORTED', 'REPORTED_AGAINST_ME', 'actor-1');

      expect(byMe).toBe(2);
      expect(againstMe).toBe(1);
    });
  });

  describe('searchByProvider', () => {
    it('returns recent violations when query is empty instead of returning empty array', async () => {
      const mockCases = [
        {
          id: 'case-1',
          status: 'REPORTED',
          description: 'Hát karaoke quá 23h',
          occurredAt: new Date('2026-11-20T23:30:00Z'),
          contract: { contractNumber: 'HD-001', customerId: 'cust-1', roomId: 'r-1' },
          violationRule: { name: 'NOISE_DISTURBANCE' },
          actions: [],
        },
      ];
      const prisma = {
        violationCase: {
          findMany: jest.fn().mockResolvedValue(mockCases),
        },
      };
      const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

      const results = await service.searchByProvider('provider-1', '');
      expect(results).toHaveLength(1);
      expect(prisma.violationCase.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { providerId: 'provider-1' },
          orderBy: { occurredAt: 'desc' },
          take: 10,
        }),
      );
    });
  });

  describe('findByProvider customer report categorization', () => {
    it('categorizes BOTH-rule customer report as REPORTED_AGAINST_ME using contract.customerId', async () => {
      const prisma = {
        violationCase: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'case-both-cust',
              contractId: 'contract-1',
              providerId: 'provider-1',
              reportedBy: 'customer-1',
              serviceId: 'service-1',
              status: 'REPORTED',
              description: 'Hủy lịch đột xuất',
              occurredAt: new Date('2026-11-20T10:00:00Z'),
              isAutoGenerated: false,
              triggerExecutionId: null,
              violationRule: { name: 'Hủy lịch hẹn dịch vụ đột xuất dưới 2 giờ', targetType: 'BOTH' },
              contract: { contractNumber: 'HD-001', roomId: null, customerId: 'customer-1' },
              actions: [],
              appeals: [],
              evidence: [],
            },
          ]),
        },
      };
      const service = new ViolationsService(prisma as any, {} as any, {} as any, {} as any);

      const results = await service.findByProvider('provider-1', 'provider-user-1');
      expect(results).toHaveLength(1);
      expect(results[0].reportView).toBe('REPORTED_AGAINST_ME');
      expect(results[0].canProviderAppeal).toBe(true);
      expect(results[0].serviceId).toBe('service-1');
    });
  });
});

describe('ViolationsService.adminHandleViolationAction', () => {
  const createService = (targetType: 'CUSTOMER' | 'PROVIDER' | 'BOTH') => {
    const tx: any = {
      violationCase: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'case-fine-1',
          status: 'REPORTED',
          contractId: 'contract-1',
          serviceId: 'service-1',
          contract: { id: 'contract-1', customerId: 'customer-1', providerId: 'provider-1', status: 'ACTIVE' },
          violationRule: { targetType },
        }),
        update: jest.fn().mockResolvedValue({ id: 'case-fine-1', status: 'RESOLVED' }),
      },
      violationAppeal: { findFirst: jest.fn().mockResolvedValue(null) },
      violationAction: { create: jest.fn().mockResolvedValue({ id: 'action-1' }) },
      contract: { findUnique: jest.fn().mockResolvedValue({ isExecutionPaused: false }) },
      restriction: { create: jest.fn() },
    };
    const prisma = { $transaction: jest.fn((callback: (db: any) => unknown) => callback(tx)) };
    const outbox = { publishLocal: jest.fn().mockResolvedValue(undefined) };
    const secureRpc = { send: jest.fn().mockResolvedValue([{ id: 'paid-invoice-1', paidAmount: 400000, availableRefundAmount: 300000 }]) };
    const service = new ViolationsService(prisma as any, {} as any, secureRpc as any, outbox as any, undefined, {} as any);
    return { service, tx, prisma, outbox, secureRpc };
  };

  it('publishes a fine event for the liable customer so Billing can create the fine invoice', async () => {
    const { service, outbox, tx } = createService('CUSTOMER');

    await service.adminHandleViolationAction({
      violationCaseId: 'case-fine-1', action: 'FINE', reason: 'Vi phạm đã được xác minh',
      amount: 250000, adminUserId: 'admin-1',
    });

    expect(outbox.publishLocal).toHaveBeenCalledWith(tx, expect.objectContaining({
      eventType: 'violation.fine_imposed.v1',
      payload: expect.objectContaining({ liablePartyType: 'CUSTOMER', liablePartyId: 'customer-1', fineAmount: 250000 }),
    }));
    expect(tx.violationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actionType: 'FINE', liablePartyType: 'CUSTOMER', amount: expect.anything() }),
    }));
  });

  it('blocks provider fines without refund invoice details and converts valid provider penalty to REFUND', async () => {
    const { service, outbox, tx } = createService('PROVIDER');

    await expect(service.adminHandleViolationAction({
      violationCaseId: 'case-fine-1', action: 'FINE', reason: 'Provider vi phạm',
      amount: 250000, adminUserId: 'admin-1',
    })).rejects.toThrow('Chọn hóa đơn đã thanh toán và cách tính tiền hoàn.');

    expect(tx.violationAction.create).not.toHaveBeenCalled();
    expect(outbox.publishLocal).not.toHaveBeenCalled();

    await service.adminHandleViolationAction({
      violationCaseId: 'case-fine-1', action: 'FINE', reason: 'Provider vi phạm',
      amount: 200000, invoiceId: 'paid-invoice-1', refundMode: 'AMOUNT', adminUserId: 'admin-1',
    });

    expect(tx.violationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actionType: 'REFUND', invoiceId: 'paid-invoice-1', liablePartyType: 'PROVIDER' }),
    }));
    expect(outbox.publishLocal).toHaveBeenCalledWith(tx, expect.objectContaining({
      eventType: 'billing.violation_refund_approved.v1',
    }));
  });

  it('reuses Billing refund eligibility and publishes the existing refund-approved event', async () => {
    const { service, outbox, tx, secureRpc } = createService('PROVIDER');

    await service.adminHandleViolationAction({
      violationCaseId: 'case-fine-1', action: 'REFUND', reason: 'Hoàn lại một phần cho khách hàng',
      amount: 200000, invoiceId: 'paid-invoice-1', refundMode: 'AMOUNT', adminUserId: 'admin-1',
    });

    expect(secureRpc.send).toHaveBeenCalledWith(expect.anything(), { cmd: expect.any(String) }, { contractId: 'contract-1' });
    expect(outbox.publishLocal).toHaveBeenCalledWith(tx, expect.objectContaining({
      eventType: 'billing.violation_refund_approved.v1',
      payload: expect.objectContaining({
        invoiceId: 'paid-invoice-1', contractId: 'contract-1', customerId: 'customer-1', providerId: 'provider-1',
        refundAmount: 200000, refundMode: 'AMOUNT',
      }),
    }));
    expect(outbox.publishLocal.mock.calls[0][1].payload).not.toHaveProperty('ratePercent');
    expect(tx.violationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actionType: 'REFUND', invoiceId: 'paid-invoice-1', liablePartyType: 'PROVIDER' }),
    }));
  });

  it('calculates percentage refunds from the paid amount returned by Billing', async () => {
    const { service, outbox, tx } = createService('PROVIDER');

    await service.adminHandleViolationAction({
      violationCaseId: 'case-fine-1', action: 'REFUND', reason: 'Hoàn 25 phần trăm',
      invoiceId: 'paid-invoice-1', refundMode: 'PERCENTAGE', ratePercent: 25, adminUserId: 'admin-1',
    });

    expect(tx.violationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actionType: 'REFUND', amount: expect.anything(), ratePercent: expect.anything() }),
    }));
    expect(outbox.publishLocal).toHaveBeenCalledWith(tx, expect.objectContaining({
      payload: expect.objectContaining({ refundAmount: 100000, refundMode: 'PERCENTAGE', ratePercent: 25 }),
    }));
  });
});
