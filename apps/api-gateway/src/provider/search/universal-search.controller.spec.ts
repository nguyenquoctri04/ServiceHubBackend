import { Test, TestingModule } from '@nestjs/testing';
import { UniversalSearchController } from './universal-search.controller';
import { UniversalSearchService } from './universal-search.service';
import { ProviderCacheService } from '../provider-cache.service';
import { SearchMode } from './dto/universal-search.dto';

describe('UniversalSearchController', () => {
  let controller: UniversalSearchController;
  let mockSearchService: any;
  let mockProviderCache: any;

  beforeEach(async () => {
    mockSearchService = {
      search: jest.fn().mockResolvedValue({
        query: '302',
        fastResults: [],
        quickActions: [],
        aiSummary: { isAiTriggered: false },
      }),
    };

    mockProviderCache = {
      resolveActiveProvider: jest.fn().mockResolvedValue('provider-uuid-123'),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UniversalSearchController],
      providers: [
        { provide: UniversalSearchService, useValue: mockSearchService },
        { provide: ProviderCacheService, useValue: mockProviderCache },
      ],
    }).compile();

    controller = module.get<UniversalSearchController>(UniversalSearchController);
  });

  it('resolves active provider and calls search service with providerId and dto', async () => {
    const user = { id: 'user-1', email: 'test@example.com', role: 'PROVIDER', providerId: 'provider-uuid-123' };
    const query = { q: '302', limit: 10, mode: SearchMode.AUTO };

    const result = await controller.universalSearch(user, query);

    expect(mockProviderCache.resolveActiveProvider).toHaveBeenCalledWith(user);
    expect(mockSearchService.search).toHaveBeenCalledWith(
      'provider-uuid-123',
      query,
      undefined,
      'user-1',
    );
    expect(result.query).toBe('302');
  });
});
