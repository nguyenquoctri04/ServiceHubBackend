import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GeminiProviderService } from './gemini-provider.service';
import { ProviderInsightSnapshot } from './dto/provider-insight.dto';

describe('GeminiProviderService', () => {
  let service: GeminiProviderService;

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'GEMINI_API_KEY') return 'test-gemini-key';
      if (key === 'GEMINI_PRIMARY_MODEL') return 'gemini-flash-lite-latest';
      if (key === 'GEMINI_FAILOVER_MODEL') return 'gemini-3.1-flash-lite';
      if (key === 'GEMINI_API_URL') return 'https://test-api.google.com';
      return null;
    }),
  };

  const dummySnapshot: ProviderInsightSnapshot = {
    providerId: 'provider-1',
    period: '2026-11',
    generatedAt: new Date().toISOString(),
    revenue: {
      currentMonth: 150000000,
      previousMonth: 140000000,
      deltaAmount: 10000000,
      deltaPercent: 7.14,
      paidAmount: 120000000,
      unpaidAmount: 30000000,
      status: 'COMPLETE',
    },
    contracts: {
      activeContracts: 25,
      pendingRequests: 2,
      expiringCount: 1,
      topExpiring: [
        {
          contractId: 'contract-99',
          contractNumber: 'HD-2026-099',
          roomName: 'Căn hộ A101',
          daysUntilExpiration: 5,
        },
      ],
    },
    occupancy: {
      totalRooms: 30,
      occupiedRooms: 25,
      occupancyRate: 83.3,
    },
    violations: {
      reportedCount: 0,
    },
    meters: {
      totalMeters: 30,
      recordedMeters: 28,
    },
    snapshotHash: 'dummyhash123',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GeminiProviderService,
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<GeminiProviderService>(GeminiProviderService);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('Concurrency & Rate Limiting', () => {
    it('should allow up to 2 concurrent calls in memory', async () => {
      const slot1 = await service.acquireRateLimitSlot();
      const slot2 = await service.acquireRateLimitSlot();
      const slot3 = await service.acquireRateLimitSlot();

      expect(slot1).toBe(true);
      expect(slot2).toBe(true);
      expect(slot3).toBe(false); // Exceeded 2 slots

      await service.releaseRateLimitSlot();
      const slotAgain = await service.acquireRateLimitSlot();
      expect(slotAgain).toBe(true);
    });

    it('should acquire Redis slot atomically with TTL and fall back to in-memory if Redis eval throws', async () => {
      const mockEval = jest.fn().mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('Redis down'));
      (service as any).redisClient = {
        status: 'ready',
        eval: mockEval,
        quit: jest.fn().mockResolvedValue(undefined),
      };

      const redisAllowed = await service.acquireRateLimitSlot();
      expect(redisAllowed).toBe(true);
      expect(mockEval).toHaveBeenCalledWith(
        expect.stringContaining('EXPIRE'),
        2,
        'sh:ai:semaphore:slots',
        'sh:ai:ratelimit:bucket',
        expect.any(String),
        '60000',
        '2',
        '10',
        '30',
        expect.any(String),
      );

      const fallbackAllowed = await service.acquireRateLimitSlot();
      expect(fallbackAllowed).toBe(true);
    });
  });

  describe('generateInsight', () => {
    it('should successfully return insight using Primary Model', async () => {
      const validAiResponse = {
        summary: 'Doanh thu tháng 11 tăng 7.14% nhờ thêm hợp đồng Căn hộ A101.',
        revenueDrivers: [
          {
            claim: 'Tăng thu hợp đồng mới',
            impactAmount: 10000000,
            direction: 'POSITIVE',
            sourceRef: 'billing:invoices:2026-11',
            confidence: 0.95,
          },
        ],
        actionIntents: [
          {
            id: 'intent-1',
            priority: 'HIGH',
            title: 'Gia hạn hợp đồng Căn hộ A101',
            description: 'Hợp đồng sắp hết hạn trong 5 ngày',
            intentType: 'PREFILL_CONTRACT_AMENDMENT',
            targetRoute: '/provider/contracts/contract-99',
            prefilledPayload: { extensionMonths: 12 },
            requiresConfirmation: true,
          },
        ],
      };

      // Mock httpClient.post
      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify(validAiResponse) }],
                },
              },
            ],
          },
        });

      const result = await service.generateInsight(dummySnapshot);

      expect(result).toBeDefined();
      expect(result?.model).toBe('gemini-flash-lite-latest');
      expect(result?.insight.summary).toContain('Doanh thu tháng 11');
      expect(postSpy).toHaveBeenCalledTimes(1);
    });

    it('should parse response wrapped in markdown code blocks even with surrounding commentary', async () => {
      const validAiResponse = {
        summary: 'Doanh thu được bọc trong markdown code fence.',
        revenueDrivers: [],
        actionIntents: [],
      };
      const textWithCommentary = `Dưới đây là kết quả phân tích:\n\`\`\`json\n${JSON.stringify(validAiResponse)}\n\`\`\`\nChúc bạn một ngày làm việc hiệu quả!`;

      jest.spyOn((service as any).httpClient, 'post').mockResolvedValueOnce({
        data: {
          candidates: [
            {
              content: {
                parts: [{ text: textWithCommentary }],
              },
            },
          ],
        },
      });

      const result = await service.generateInsight(dummySnapshot);
      expect(result).toBeDefined();
      expect(result?.insight.summary).toBe('Doanh thu được bọc trong markdown code fence.');
    });

    it('should retry on HTTP 503 with Decorrelated Jitter and failover if primary retries exhaust', async () => {
      const validAiResponse = {
        summary: 'Phục hồi thành công qua failover.',
        revenueDrivers: [],
        actionIntents: [],
      };

      const error503 = { response: { status: 503 } };
      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        // Primary fails 3 times on 503 (initial + 2 retries)
        .mockRejectedValueOnce(error503)
        .mockRejectedValueOnce(error503)
        .mockRejectedValueOnce(error503)
        // Failover succeeds
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify(validAiResponse) }],
                },
              },
            ],
          },
        });

      const result = await service.generateInsight(dummySnapshot);
      expect(result).toBeDefined();
      expect(result?.model).toBe('gemini-3.1-flash-lite');
      expect(postSpy).toHaveBeenCalledTimes(4); // 3 primary retries + 1 failover
    });

    it('should failover to Secondary Model if Primary Model returns error', async () => {
      const validAiResponse = {
        summary: 'Doanh thu ổn định.',
        revenueDrivers: [],
        actionIntents: [],
      };

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        // Primary returns error
        .mockRejectedValueOnce(new Error('Model unavailable'))
        // Failover returns 200
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify(validAiResponse) }],
                },
              },
            ],
          },
        });

      const result = await service.generateInsight(dummySnapshot);

      expect(result).toBeDefined();
      expect(result?.model).toBe('gemini-3.1-flash-lite');
      expect(postSpy).toHaveBeenCalledTimes(2);
    });

    it('should trigger Circuit Breaker after 3 consecutive failures', async () => {
      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockRejectedValue(new Error('500 Internal Server Error'));

      // 3 failures
      await service.generateInsight(dummySnapshot);
      await service.generateInsight(dummySnapshot);
      await service.generateInsight(dummySnapshot);

      // 4th call: circuit breaker should be OPEN and return null without calling httpClient
      postSpy.mockClear();
      const result = await service.generateInsight(dummySnapshot);

      expect(result).toBeNull();
      expect(postSpy).not.toHaveBeenCalled();
    });

    it('should not inject hardcoded P.202 violation warning when no expiring violation exists, and should request POSITIVE driver on revenue growth', () => {
      const prompt = (service as any).buildUserPrompt(dummySnapshot) as string;
      expect(prompt).not.toContain('P.202');
      expect(prompt).toContain('KHÔNG có hợp đồng vi phạm sắp hết hạn');
      expect(prompt).toContain('direction = "POSITIVE"');
    });
  });
});
