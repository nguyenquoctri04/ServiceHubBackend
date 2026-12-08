import { Test, TestingModule } from '@nestjs/testing';
import { ProviderInsightsController } from './provider-insights.controller';
import { ProviderCacheService } from '../provider-cache.service';
import { ProviderInsightsService } from './provider-insights.service';

describe('ProviderInsightsController', () => {
  let controller: ProviderInsightsController;
  let cacheService: ProviderCacheService;
  let insightsService: ProviderInsightsService;

  const mockCacheService = {
    resolveActiveProvider: jest.fn().mockResolvedValue('provider-test-1'),
  };

  const mockInsightsService = {
    getProviderInsight: jest.fn().mockResolvedValue({
      summary: 'Doanh thu tháng 11 tăng 10%',
      revenueDrivers: [],
      actionIntents: [],
      dataStatus: 'COMPLETE',
    }),
    recordFeedback: jest.fn().mockResolvedValue({ success: true }),
  };

  const mockUser = {
    id: 'user-1',
    email: 'test@provider.com',
    role: 'PROVIDER',
    providerId: 'provider-test-1',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ProviderInsightsController],
      providers: [
        { provide: ProviderCacheService, useValue: mockCacheService },
        { provide: ProviderInsightsService, useValue: mockInsightsService },
      ],
    }).compile();

    controller = module.get<ProviderInsightsController>(ProviderInsightsController);
    cacheService = module.get<ProviderCacheService>(ProviderCacheService);
    insightsService = module.get<ProviderInsightsService>(ProviderInsightsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('getAiInsights', () => {
    it('should resolve providerId server-side and fetch insight', async () => {
      const result = await controller.getAiInsights(mockUser, { period: '2026-11' });

      expect(mockCacheService.resolveActiveProvider).toHaveBeenCalledWith(mockUser);
      expect(mockInsightsService.getProviderInsight).toHaveBeenCalledWith(
        'provider-test-1',
        '2026-11',
        undefined,
        undefined,
        'user-1',
      );
      expect(result.summary).toContain('Doanh thu tháng 11');
    });
  });

  describe('recordFeedback', () => {
    it('should resolve providerId and submit feedback', async () => {
      const feedbackDto = {
        insightRef: 'hash-abc',
        rating: 'USEFUL' as const,
        reason: 'Rất hữu ích',
      };

      const result = await controller.recordFeedback(mockUser, feedbackDto);

      expect(mockCacheService.resolveActiveProvider).toHaveBeenCalledWith(mockUser);
      expect(mockInsightsService.recordFeedback).toHaveBeenCalledWith(
        'provider-test-1',
        feedbackDto,
      );
      expect(result.success).toBe(true);
    });
  });
});
