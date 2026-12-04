import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ProviderInsightsService } from './provider-insights.service';
import { SnapshotBuilderService } from './snapshot-builder.service';
import { GeminiProviderService } from './gemini-provider.service';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { ProviderInsightSnapshot } from './dto/provider-insight.dto';

describe('ProviderInsightsService', () => {
  let service: ProviderInsightsService;
  let snapshotBuilder: SnapshotBuilderService;
  let geminiProvider: GeminiProviderService;
  let auditEmitter: AuditEmitterService;

  const mockSnapshotBuilder = {
    buildSnapshot: jest.fn(),
  };

  const mockGeminiProvider = {
    generateInsight: jest.fn(),
  };

  const mockAuditEmitter = {
    emit: jest.fn(),
  };

  const mockConfigService = {
    get: jest.fn().mockReturnValue(null),
  };

  const baseSnapshot: ProviderInsightSnapshot = {
    providerId: 'provider-1',
    period: '2026-11',
    generatedAt: new Date().toISOString(),
    revenue: {
      currentMonth: 100000000,
      previousMonth: 99000000,
      deltaAmount: 1000000,
      deltaPercent: 1.01, // delta < 5%
      paidAmount: 90000000,
      unpaidAmount: 10000000,
      status: 'COMPLETE',
    },
    contracts: {
      activeContracts: 10,
      pendingRequests: 0,
      expiringCount: 0,
      topExpiring: [],
    },
    occupancy: {
      totalRooms: 10,
      occupiedRooms: 10,
      occupancyRate: 100,
    },
    violations: {
      reportedCount: 0,
    },
    meters: {
      totalMeters: 10,
      recordedMeters: 10,
    },
    snapshotHash: 'hash-stable-123',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProviderInsightsService,
        { provide: SnapshotBuilderService, useValue: mockSnapshotBuilder },
        { provide: GeminiProviderService, useValue: mockGeminiProvider },
        { provide: AuditEmitterService, useValue: mockAuditEmitter },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<ProviderInsightsService>(ProviderInsightsService);
    snapshotBuilder = module.get<SnapshotBuilderService>(SnapshotBuilderService);
    geminiProvider = module.get<GeminiProviderService>(GeminiProviderService);
    auditEmitter = module.get<AuditEmitterService>(AuditEmitterService);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should activate Tier 3 Rule-based insight directly when delta < 5% (0 LLM call)', async () => {
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(baseSnapshot);

    const insight = await service.getProviderInsight('provider-1');

    expect(insight).toBeDefined();
    expect(insight?.dataStatus).toBe('RULE_BASED');
    expect(insight?.summary).toContain('Doanh thu kỳ 2026-11 đạt 100.000.000 VNĐ (+1.01%)');
    expect(mockGeminiProvider.generateInsight).not.toHaveBeenCalled();
  });

  it('should generate structured action intents for overdue billing, expiring contracts, and violations', async () => {
    const multiIssueSnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      revenue: {
        ...baseSnapshot.revenue,
        unpaidAmount: 25000000,
        deltaPercent: 1.0,
      },
      contracts: {
        ...baseSnapshot.contracts,
        violationCount: 3,
        topExpiring: [
          {
            contractId: 'contract-99',
            contractNumber: 'HD-2026-0099',
            roomName: 'Phòng 301',
            daysUntilExpiration: 0,
          },
        ],
      },
      snapshotHash: 'hash-multi-issue-123',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(multiIssueSnapshot);

    const insight = await service.getProviderInsight('provider-1');

    expect(insight).toBeDefined();
    expect(insight?.actionIntents).toHaveLength(3);
    const routes = insight?.actionIntents.map((a) => a.targetRoute);
    expect(routes).toContain('/provider/contracts/contract-99');
    expect(routes).toContain('/provider/billing?status=OVERDUE');
    expect(routes).toContain('/provider/violations?status=REPORTED');
    const violationIntent = insight?.actionIntents.find((a) => a.targetRoute?.includes('/provider/violations'));
    expect(violationIntent?.title).toBe('Xử lý 3 vụ vi phạm hợp đồng');
  });

  it('should recommend renegotiation with security clause when expiring contract has a violation', async () => {
    const violationExpiringSnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      contracts: {
        ...baseSnapshot.contracts,
        topExpiring: [
          {
            contractId: 'c-202',
            contractNumber: 'HD-2026-0006',
            roomName: 'P.202',
            daysUntilExpiration: 4,
            hasViolation: true,
            violationType: 'NOISE_DISTURBANCE',
            violationDescription: 'Mở nhạc lớn sau 23h15',
          },
        ],
      },
      snapshotHash: 'hash-expiring-violation-999',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(violationExpiringSnapshot);

    const insight = await service.getProviderInsight('provider-1');
    expect(insight).toBeDefined();
    expect(insight?.summary).toContain('P.202');
    expect(insight?.summary).toContain('vi phạm');
    const expiringIntent = insight?.actionIntents.find((a) => a.targetRoute?.includes('/provider/contracts/c-202'));
    expect(expiringIntent?.title).toContain('Tái đàm phán / Bàn giao P.202');
    expect(expiringIntent?.title).toContain('Cảnh báo vi phạm');
    expect(expiringIntent?.prefilledPayload).toEqual({ extensionMonths: 12, requireSecurityClause: true });
  });

  it('should accurately use pendingCount instead of total reportedCount when different', async () => {
    const splitViolationsSnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      contracts: {
        ...baseSnapshot.contracts,
        violationCount: 6,
        pendingViolationCount: 4,
      },
      violations: {
        reportedCount: 6,
        pendingCount: 4,
      },
      snapshotHash: 'hash-split-violations-456',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(splitViolationsSnapshot);

    const insight = await service.getProviderInsight('provider-1');

    expect(insight).toBeDefined();
    const violationIntent = insight?.actionIntents.find((a) => a.targetRoute?.includes('/provider/violations'));
    expect(violationIntent?.title).toBe('Xử lý 4 vụ vi phạm hợp đồng');
    const violationDriver = insight?.revenueDrivers.find((d) => d.sourceRef === 'contracts:violations');
    expect(violationDriver?.claim).toBe('Kỷ luật & Tranh chấp: Có 4 vụ vi phạm hợp đồng chờ xử lý (trên tổng số 6 vụ ghi nhận)');
  });

  it('should recommend catalog review when occupancy is below 50%', async () => {
    const lowOccupancySnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      occupancy: {
        totalRooms: 40,
        occupiedRooms: 6,
        occupancyRate: 15.0,
      },
      revenue: {
        ...baseSnapshot.revenue,
        deltaPercent: 1.0,
      },
      snapshotHash: 'hash-low-occ-789',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(lowOccupancySnapshot);

    const insight = await service.getProviderInsight('provider-1');

    expect(insight).toBeDefined();
    const catalogAction = insight?.actionIntents.find((a) => a.targetRoute === '/provider/catalog');
    expect(catalogAction).toBeDefined();
    expect(catalogAction?.title).toContain('Rà soát bảng giá');
  });

  it('should call Gemini when delta >= 5% and return COMPLETE insight', async () => {
    const highDeltaSnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      revenue: {
        ...baseSnapshot.revenue,
        currentMonth: 120000000,
        previousMonth: 100000000,
        deltaAmount: 20000000,
        deltaPercent: 20.0,
      },
      snapshotHash: 'hash-high-delta-456',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(highDeltaSnapshot);

    mockGeminiProvider.generateInsight.mockResolvedValueOnce({
      insight: {
        summary: 'Doanh thu tăng vọt 20% do khai thác thêm căn hộ mới.',
        revenueDrivers: [],
        actionIntents: [],
        dataStatus: 'COMPLETE',
        asOf: new Date().toISOString(),
      },
      model: 'gemini-flash-lite-latest',
      latencyMs: 1200,
    });

    const insight = await service.getProviderInsight('provider-1');

    expect(insight).toBeDefined();
    expect(insight?.dataStatus).toBe('COMPLETE');
    expect(insight?.modelMetadata?.engine).toBe('gemini-flash-lite-latest');
    expect(mockGeminiProvider.generateInsight).toHaveBeenCalledTimes(1);
  });

  it('should fall back to DEGRADED Tier 3 insight when Gemini fails', async () => {
    const highDeltaSnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      revenue: {
        ...baseSnapshot.revenue,
        deltaPercent: 15.0,
      },
      snapshotHash: 'hash-model-fail-789',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(highDeltaSnapshot);
    mockGeminiProvider.generateInsight.mockResolvedValueOnce(null); // Model failure

    const insight = await service.getProviderInsight('provider-1');

    expect(insight).toBeDefined();
    expect(insight?.dataStatus).toBe('DEGRADED');
    expect(insight?.summary).toContain('Tổng hợp số liệu vận hành:');
  });

  it('should serve from cache on subsequent calls when snapshot is identical', async () => {
    mockSnapshotBuilder.buildSnapshot.mockResolvedValue(baseSnapshot);

    // Call 1: Populates in-memory cache
    const insight1 = await service.getProviderInsight('provider-1');
    expect(insight1).toBeDefined();
    expect(mockGeminiProvider.generateInsight).not.toHaveBeenCalled();

    // Call 2: Returns directly from cache
    const insight2 = await service.getProviderInsight('provider-1');
    expect(insight2).toBeDefined();
    expect(insight2?.summary).toBe(insight1?.summary);
  });

  it('should record feedback via auditEmitter', async () => {
    const result = await service.recordFeedback('provider-1', {
      insightRef: 'hash-123',
      rating: 'USEFUL',
      reason: 'Phân tích rất chuẩn',
    });

    expect(result.success).toBe(true);
    expect(mockAuditEmitter.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'INSIGHT_FEEDBACK',
        userId: 'provider-1',
        entityId: 'hash-123',
      }),
    );
  });

  it('should return null when kill-switch FEATURE_PROVIDER_AI_INSIGHTS is false', async () => {
    mockConfigService.get.mockImplementationOnce((key: string) => {
      if (key === 'FEATURE_PROVIDER_AI_INSIGHTS') return 'false';
      return null;
    });

    const insight = await service.getProviderInsight('provider-1');
    expect(insight).toBeNull();
    expect(mockSnapshotBuilder.buildSnapshot).not.toHaveBeenCalled();
  });

  it('should generate tailored narrative and actions for EXTERNAL_SERVICE without room metrics', async () => {
    const extSnapshot: ProviderInsightSnapshot = {
      ...baseSnapshot,
      providerId: 'provider-26',
      providerType: 'EXTERNAL_SERVICE',
      occupancy: {
        totalRooms: 0,
        occupiedRooms: 0,
        occupancyRate: 0,
      },
      revenue: {
        ...baseSnapshot.revenue,
        unpaidAmount: 16000000,
        deltaPercent: -51.61,
      },
      contracts: {
        ...baseSnapshot.contracts,
        topExpiring: [
          {
            contractId: 'contract-136',
            contractNumber: 'HD-DV-0136',
            daysUntilExpiration: 5,
            hasViolation: true,
            violationType: 'SERVICE_CANCELLATION',
          },
        ],
      },
      violations: {
        reportedCount: 2,
        pendingCount: 2,
      },
      snapshotHash: 'hash-ext-p26',
    };
    mockSnapshotBuilder.buildSnapshot.mockResolvedValueOnce(extSnapshot);

    const insight = await service.getProviderInsight('provider-26');

    expect(insight).toBeDefined();
    expect(insight?.summary).toContain('Dịch vụ Tiện ích');
    expect(insight?.summary).not.toContain('phòng trống');
    expect(insight?.summary).not.toContain('công tơ điện nước');
    const catalogAction = insight?.actionIntents.find((a) => a.targetRoute === '/provider/catalog');
    expect(catalogAction?.title).toContain('Tối ưu gói combo');
    const expiringAction = insight?.actionIntents.find((a) => a.targetRoute?.includes('/provider/contracts/contract-136'));
    expect(expiringAction?.title).toContain('Gia hạn HD-DV-0136');
  });
});
