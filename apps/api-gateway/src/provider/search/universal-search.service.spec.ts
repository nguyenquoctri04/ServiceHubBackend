import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { UniversalSearchService, tokenizePiiWithVault, EntityVault } from './universal-search.service';
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { GeminiProviderService } from '../insights/gemini-provider.service';
import { SearchMode } from './dto/universal-search.dto';

describe('UniversalSearchService', () => {
  let service: UniversalSearchService;
  let testingModule: TestingModule;
  let mockContractClient: any;
  let mockCatalogClient: any;
  let mockBillingClient: any;
  let mockIdentityClient: any;
  let mockProxy: any;
  let mockConfigService: any;
  let mockGeminiProvider: any;
  let mockAuditEmitter: any;

  beforeEach(async () => {
    mockContractClient = { name: 'CONTRACT_SERVICE' };
    mockCatalogClient = { name: 'CATALOG_SERVICE' };
    mockBillingClient = { name: 'BILLING_SERVICE' };
    mockIdentityClient = { name: 'IDENTITY_SERVICE' };
    mockProxy = {
      send: jest.fn(),
    };
    mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === 'GEMINI_API_KEY') return 'test-key';
        if (key === 'FEATURE_PROVIDER_AI_INSIGHTS') return 'true';
        return null;
      }),
    };
    mockGeminiProvider = {
      acquireRateLimitSlot: jest.fn().mockResolvedValue(true),
      releaseRateLimitSlot: jest.fn().mockResolvedValue(undefined),
      recordAdditionalRpmCall: jest.fn().mockResolvedValue(undefined),
      recordSuccess: jest.fn(),
      recordFailure: jest.fn(),
    };
    mockAuditEmitter = {
      emit: jest.fn(),
    };

    testingModule = await Test.createTestingModule({
      providers: [
        UniversalSearchService,
        { provide: 'CONTRACT_SERVICE', useValue: mockContractClient },
        { provide: 'CATALOG_SERVICE', useValue: mockCatalogClient },
        { provide: 'BILLING_SERVICE', useValue: mockBillingClient },
        { provide: 'IDENTITY_SERVICE', useValue: mockIdentityClient },
        { provide: GatewayProxyService, useValue: mockProxy },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: GeminiProviderService, useValue: mockGeminiProvider },
        { provide: AuditEmitterService, useValue: mockAuditEmitter },
      ],
    }).compile();

    service = testingModule.get<UniversalSearchService>(UniversalSearchService);
  });

  afterEach(async () => {
    await testingModule?.close();
    jest.clearAllMocks();
  });

  describe('shouldTriggerSemanticAi (token-aware matching)', () => {
    it('returns true when mode is explicitly SEMANTIC', () => {
      expect(service.shouldTriggerSemanticAi('302', SearchMode.SEMANTIC)).toBe(true);
    });

    it('returns false when mode is explicitly LEXICAL', () => {
      expect(
        service.shouldTriggerSemanticAi(
          'Hợp đồng nào sắp hết hạn trong tuần này?',
          SearchMode.LEXICAL,
        ),
      ).toBe(false);
    });

    it('returns false in AUTO mode for short keyword, code, or names containing "ai" substring', () => {
      expect(service.shouldTriggerSemanticAi('HD-2024-001', SearchMode.AUTO)).toBe(false);
      expect(service.shouldTriggerSemanticAi('302', SearchMode.AUTO)).toBe(false);
      expect(service.shouldTriggerSemanticAi('Nguyễn Văn A', SearchMode.AUTO)).toBe(false);
      expect(service.shouldTriggerSemanticAi('Nguyễn Văn Hai', SearchMode.AUTO)).toBe(false);
      expect(service.shouldTriggerSemanticAi('phòng tài chính', SearchMode.AUTO)).toBe(false);
      expect(service.shouldTriggerSemanticAi('hợp đồng ngày mai', SearchMode.AUTO)).toBe(false);
    });

    it('returns true in AUTO mode for genuine questions with word-boundary indicators', () => {
      expect(
        service.shouldTriggerSemanticAi(
          'Hợp đồng nào sắp hết hạn trong tuần này?',
          SearchMode.AUTO,
        ),
      ).toBe(true);
      expect(
        service.shouldTriggerSemanticAi(
          'Khách phòng nào chưa đóng tiền điện?',
          SearchMode.AUTO,
        ),
      ).toBe(true);
      expect(
        service.shouldTriggerSemanticAi('Ai là khách thuê phòng 302', SearchMode.AUTO),
      ).toBe(true);
      // Unaccented & imperative Vietnamese questions
      expect(
        service.shouldTriggerSemanticAi('hop dong nao sap het han', SearchMode.AUTO),
      ).toBe(true);
      expect(
        service.shouldTriggerSemanticAi('Liệt kê hợp đồng hết hạn', SearchMode.AUTO),
      ).toBe(true);
      expect(
        service.shouldTriggerSemanticAi('Kiểm tra công nợ quá hạn', SearchMode.AUTO),
      ).toBe(true);
      expect(
        service.shouldTriggerSemanticAi(
          'Tổng doanh thu của doanh nghiệp từ đầu đến hiện tại',
          SearchMode.AUTO,
        ),
      ).toBe(true);
    });
  });

  describe('Workspace Scoping, Accent-Insensitivity, Interleaving & Cross-Entity Linking', () => {
    it('supports unaccented Vietnamese search for quick actions and customer matching', async () => {
      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.search') {
          return Promise.resolve([
            {
              id: 'c-unaccent',
              contractNumber: 'HD-100',
              customerId: 'cust-unaccent',
              customerName: 'Nguyễn Văn An',
              customerPhone: '0901112223',
              status: 'ACTIVE',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const res = await service.search('provider-123', { q: 'nguyen van an' });
      expect(res.fastResults.some((r) => r.type === 'CUSTOMER' && r.id === 'cust-unaccent')).toBe(
        true,
      );

      const actionRes = await service.search('provider-123', { q: 'tao hop dong' });
      expect(actionRes.quickActions.some((a) => a.id === 'action-contracts-list')).toBe(true);

      const meterActionRes = await service.search('provider-123', { q: 'chot so' });
      expect(meterActionRes.quickActions.some((a) => a.id === 'action-meter-reading')).toBe(true);
    });

    it('searches PROPERTY, SERVICE, VIOLATION and deep-links ROOM to /provider/properties/:propertyId and INVOICE to ?search=', async () => {
      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            {
              id: 'room-1',
              roomNumber: '302',
              status: 'OCCUPIED',
              floor: { block: { property: { id: 'prop-99', propertyName: 'Landmark' } } },
            },
          ]);
        }
        if (pattern.cmd === 'catalog.properties.searchForProvider') {
          return Promise.resolve([
            { id: 'prop-99', propertyName: 'Landmark', address: 'Quận 1' },
          ]);
        }
        if (pattern.cmd === 'services.find') {
          return Promise.resolve({
            data: [{ id: 'svc-1', name: 'Dọn phòng định kỳ', status: 'ACTIVE' }],
          });
        }
        if (pattern.cmd === 'contracts.violations.search') {
          return Promise.resolve([
            {
              id: 'viol-1',
              status: 'REPORTED',
              description: 'Chậm thanh toán',
              contract: { contractNumber: 'HD-302' },
            },
          ]);
        }
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [{ id: 'inv-1', invoiceNumber: 'INV-302', total: 1000000, status: 'UNPAID' }],
          });
        }
        return Promise.resolve([]);
      });

      const results = await service.performFastSearch('provider-all', '302', 10);
      const room = results.find((r) => r.type === 'ROOM');
      const prop = results.find((r) => r.type === 'PROPERTY');
      const svc = results.find((r) => r.type === 'SERVICE');
      const viol = results.find((r) => r.type === 'VIOLATION');
      const inv = results.find((r) => r.type === 'INVOICE');

      expect(room?.route).toBe('/provider/properties/prop-99');
      expect(prop?.route).toBe('/provider/properties/prop-99');
      expect(svc?.route).toBe('/provider/catalog?search=D%E1%BB%8Dn%20ph%C3%B2ng%20%C4%91%E1%BB%8Bnh%20k%E1%BB%B3');
      expect(viol?.route).toBe('/provider/violations?status=REPORTED');
      expect(inv?.route).toBe('/provider/billing?search=INV-302');
    });

    it('interleaves fast results fairly across CONTRACT, INVOICE, ROOM, CUSTOMER within limit', async () => {
      const manyContracts = Array.from({ length: 10 }, (_, idx) => ({
        id: `c-${idx}`,
        contractNumber: `HD-302-${idx}`,
        status: 'ACTIVE',
      }));
      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.search') return Promise.resolve(manyContracts);
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [{ id: 'inv-302', invoiceNumber: 'INV-302', total: 1000000, status: 'UNPAID' }],
          });
        }
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([{ id: 'room-302', roomNumber: '302', status: 'OCCUPIED' }]);
        }
        return Promise.resolve([]);
      });

      const results = await service.performFastSearch('provider-interleave', '302', 6);
      expect(results.length).toBe(6);
      expect(results.some((r) => r.type === 'CONTRACT')).toBe(true);
      expect(results.some((r) => r.type === 'INVOICE')).toBe(true);
      expect(results.some((r) => r.type === 'ROOM')).toBe(true);
    });

    it('links room -> contract -> invoice when searching by roomNumber that is not in contractNumber', async () => {
      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([{ id: 'room-uuid-302', roomNumber: '302', status: 'OCCUPIED' }]);
        }
        if (pattern.cmd === 'contracts.findActiveByRoomIds') {
          return Promise.resolve([
            { id: 'c-linked-302', contractNumber: 'HD-2026-088', status: 'ACTIVE' },
          ]);
        }
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [
              {
                id: 'inv-linked-302',
                invoiceNumber: 'INV-202611-0042',
                total: 2500000,
                status: 'UNPAID',
              },
            ],
          });
        }
        return Promise.resolve([]);
      });

      const results = await service.performFastSearch('provider-link', '302', 10);
      expect(results.some((r) => r.type === 'ROOM' && r.id === 'room-uuid-302')).toBe(true);
      expect(results.some((r) => r.type === 'CONTRACT' && r.id === 'c-linked-302')).toBe(true);
      expect(results.some((r) => r.type === 'INVOICE' && r.id === 'inv-linked-302')).toBe(true);
    });

    it('scopes quick actions, skips room RPC, and restricts routes for EXTERNAL_SERVICE', async () => {
      mockProxy.send.mockResolvedValue([]);
      const res = await service.search('provider-ext', { q: '' }, 'EXTERNAL_SERVICE');
      expect(res.quickActions.some((a) => a.route === '/provider/properties')).toBe(false);
      expect(res.quickActions.some((a) => a.route === '/provider/catalog')).toBe(true);

      await service.performFastSearch('provider-ext', 'HD-1', 10, 'EXTERNAL_SERVICE');
      expect(mockProxy.send).not.toHaveBeenCalledWith(
        mockCatalogClient,
        { cmd: 'catalog.rooms.searchForProvider' },
        expect.anything(),
        undefined,
        expect.anything(),
      );
    });
  });

  describe('performFastSearch', () => {
    it('queries bounded search RPCs with 1500ms timeout and maps contracts, invoices, rooms, and customers', async () => {
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.search') {
          return Promise.resolve([
            {
              id: 'contract-1',
              contractNumber: 'HD-302',
              customerId: 'cust-1',
              customerName: 'Nguyễn Văn A',
              customerPhone: '0901234567',
              status: 'ACTIVE',
              endDate: '2026-12-15T00:00:00.000Z',
            },
          ]);
        }
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [
              {
                id: 'inv-302',
                invoiceNumber: 'INV-302',
                total: 3500000,
                status: 'UNPAID',
              },
            ],
          });
        }
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            {
              id: 'room-302',
              roomNumber: '302',
              roomType: { name: 'Studio', basePrice: 5000000 },
              floor: { block: { property: { propertyName: 'Landmark' } } },
              status: 'OCCUPIED',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const results = await service.performFastSearch('provider-123', 'Nguyễn Văn A', 10);
      expect(mockProxy.send).toHaveBeenCalledWith(
        mockContractClient,
        { cmd: 'contracts.search' },
        { providerId: 'provider-123', query: 'Nguyễn Văn A', limit: 10 },
        undefined,
        1500,
      );
      expect(mockProxy.send).toHaveBeenCalledWith(
        mockCatalogClient,
        { cmd: 'catalog.rooms.searchForProvider' },
        { providerId: 'provider-123', query: 'Nguyễn Văn A', limit: 10 },
        undefined,
        1500,
      );
      expect(results.some((r) => r.type === 'CONTRACT' && r.id === 'contract-1')).toBe(true);
      expect(
        results.some(
          (r) => r.type === 'INVOICE' && r.id === 'inv-302' && r.subtitle.includes('3.500.000'),
        ),
      ).toBe(true);
      expect(
        results.some(
          (r) => r.type === 'ROOM' && r.id === 'room-302' && r.title.includes('Landmark'),
        ),
      ).toBe(true);
      expect(results.some((r) => r.type === 'CUSTOMER' && r.id === 'cust-1')).toBe(true);
    });

    it('returns empty fastResults and default quickActions when query is whitespace', async () => {
      const response = await service.search('provider-123', { q: '   ' });
      expect(response.query).toBe('');
      expect(response.fastResults).toEqual([]);
      expect(response.quickActions.length).toBeGreaterThan(0);
      expect(response.aiSummary.isAiTriggered).toBe(false);
    });
  });

  describe('Rate Limiting, PII Exclusion, Shared Quota & Security Guardrails', () => {
    it('enforces 3 requests per minute per provider concurrently in in-memory fallback', async () => {
      const providerId = 'provider-ratelimit-concurrent';
      const outcomes = await Promise.all([
        service.checkProviderRateLimit(providerId),
        service.checkProviderRateLimit(providerId),
        service.checkProviderRateLimit(providerId),
        service.checkProviderRateLimit(providerId),
        service.checkProviderRateLimit(providerId),
      ]);
      expect(outcomes.filter(Boolean).length).toBe(3);
      expect(outcomes.filter((x) => !x).length).toBe(2);
    });

    it('short-circuits with 0-token response when query is a simple identifier and has fast results', async () => {
      const providerId = 'provider-short-circuit';
      const fastResults = [
        {
          type: 'CONTRACT' as const,
          id: 'contract-302',
          title: 'Hợp đồng HD-302',
          subtitle: 'Trạng thái: ACTIVE',
          route: '/provider/contracts/contract-302',
        },
      ];

      const res = await service.performSemanticAiQuery(providerId, 'HD-302', fastResults);

      expect(res.isAiTriggered).toBe(false);
      expect(res.answer).toContain('HD-302');
      expect(res.actionIntent?.targetRoute).toBe('/provider/contracts/contract-302');
      expect(mockGeminiProvider.acquireRateLimitSlot).not.toHaveBeenCalled();
    });

    it('handles partial microservice failures gracefully in performFastSearch', async () => {
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.search') {
          return Promise.reject(new Error('Contract service timeout'));
        }
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [{ id: 'inv-1', invoiceNumber: 'INV-1', status: 'UNPAID' }],
          });
        }
        return Promise.resolve([]);
      });

      const results = await service.performFastSearch('provider-partial-fail', 'INV-1', 10);
      expect(results.length).toBe(1);
      expect(results[0].type).toBe('INVOICE');
    });

    it('returns graceful degradation when shared Gemini quota slot is exhausted', async () => {
      mockGeminiProvider.acquireRateLimitSlot.mockResolvedValueOnce(false);
      const res = await service.performSemanticAiQuery(
        'provider-shared-quota',
        'Hóa đơn nào chưa thanh toán?',
        [],
      );
      expect(res.isAiTriggered).toBe(false);
      expect(res.error).toBe('RATE_LIMITED');
      expect(mockAuditEmitter.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OTHER',
          entityType: 'PROVIDER_SEARCH',
          newData: expect.objectContaining({ status: 'GLOBAL_THROTTLED' }),
        }),
      );
    });

    it('excludes PII from Gemini prompt, passes API key via header, clamps bad routes, and caches hits', async () => {
      const providerId = 'provider-pii-security-test';
      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contract.expiring') {
          return Promise.resolve([
            {
              id: 'contract-exp-1',
              contractNumber: 'HD-999',
              customerName: 'Trần Thị Bí Mật',
              endDate: '2026-12-01T00:00:00.000Z',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const fastResults = [
        {
          type: 'CUSTOMER' as const,
          id: 'cust-secret',
          title: 'Trần Thị Bí Mật',
          subtitle: 'SĐT: 0988777666 | HĐ HD-999',
          route: '/provider/customers',
        },
        {
          type: 'CONTRACT' as const,
          id: 'contract-exp-1',
          title: 'Hợp đồng HD-999 - Trần Thị Bí Mật',
          subtitle: 'Trạng thái: ACTIVE',
          route: '/provider/contracts/contract-exp-1',
        },
      ];

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValue({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '```json\n{"answer":"Có 1 hợp đồng sắp hết hạn.","actionIntent":{"title":"Mở link lạ","targetRoute":"https://evil.example/steal"}}\n```',
                    },
                  ],
                },
              },
            ],
          },
        });

      const first = await service.performSemanticAiQuery(
        providerId,
        'Hợp đồng nào sắp hết hạn?',
        fastResults,
      );

      expect(first.isAiTriggered).toBe(true);
      expect(first.actionIntent?.targetRoute).toBe('/provider/dashboard');
      expect(mockGeminiProvider.acquireRateLimitSlot).toHaveBeenCalledTimes(1);
      expect(mockGeminiProvider.releaseRateLimitSlot).toHaveBeenCalledTimes(1);
      expect(mockGeminiProvider.recordSuccess).toHaveBeenCalledTimes(1);

      const [calledUrl, calledBody, calledConfig] = postSpy.mock.calls[0];
      expect(calledUrl).not.toContain('key=');
      expect((calledConfig as any)?.headers?.['x-goog-api-key']).toBe('test-key');
      expect((calledBody as any)?.system_instruction?.parts?.[0]?.text).toContain('Trợ lý Tìm kiếm & Điều hành Thông minh');
      expect((calledBody as any)?.tools?.[0]?.function_declarations?.[0]?.name).toBe('query_provider_data');
      const promptText = JSON.stringify(calledBody);
      expect(promptText).not.toContain('Trần Thị Bí Mật');
      expect(promptText).not.toContain('0988777666');
      expect(promptText).toContain('[[TENANT_1]]');

      // Repeat: cache hit should NOT invoke Gemini or consume rate limit
      const cached = await service.performSemanticAiQuery(
        providerId,
        'Hợp đồng nào sắp hết hạn?',
        fastResults,
      );
      expect(cached.isAiTriggered).toBe(true);
      expect(postSpy).toHaveBeenCalledTimes(1);
    });

    it('degrades gracefully when both primary and failover Gemini models fail and records circuit failure', async () => {
      const providerId = 'provider-failover-test';
      mockProxy.send.mockResolvedValue([]);

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockRejectedValue(new Error('503 Service Unavailable'));

      const res = await service.performSemanticAiQuery(
        providerId,
        'Tổng hợp tình hình công nợ tháng này?',
        [],
      );
      expect(postSpy).toHaveBeenCalledTimes(2);
      expect(mockGeminiProvider.recordFailure).toHaveBeenCalledTimes(1);
      expect(mockGeminiProvider.releaseRateLimitSlot).toHaveBeenCalledTimes(1);
      expect(res.isAiTriggered).toBe(false);
      expect(res.error).toBe('AI_UNAVAILABLE');
    });

    it('passes snapshotRpcTimeoutMs as 5th proxy.send argument and skips circuit penalty on HTTP 400 prompt errors', async () => {
      const providerId = 'provider-snapshot-timeout-400';
      mockProxy.send.mockResolvedValue([]);

      jest.spyOn((service as any).httpClient, 'post').mockRejectedValue({
        message: 'Bad Request',
        response: { status: 400 },
      });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Tổng hợp công nợ tháng này?',
        [],
      );

      expect(mockProxy.send).toHaveBeenCalledWith(
        mockContractClient,
        { cmd: 'contract.expiring' },
        { providerId },
        undefined,
        3000,
      );
      expect(mockGeminiProvider.recordFailure).not.toHaveBeenCalled();
      expect(mockGeminiProvider.releaseRateLimitSlot).toHaveBeenCalledTimes(1);
      expect(res.error).toBe('AI_UNAVAILABLE');
    });

    it('stops failover early on HTTP 401 auth errors and records circuit failure', async () => {
      const providerId = 'provider-auth-401';
      mockProxy.send.mockResolvedValue([]);

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockRejectedValue({
          message: 'Unauthorized',
          response: { status: 401 },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Hợp đồng nào sắp hết hạn?',
        [],
      );

      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(mockGeminiProvider.recordFailure).toHaveBeenCalledTimes(1);
      expect(mockGeminiProvider.releaseRateLimitSlot).toHaveBeenCalledTimes(1);
      expect(res.error).toBe('AI_UNAVAILABLE');
    });

    it('includes occupancySummary in bounded snapshot for PROPERTY_MANAGER and excludes it for EXTERNAL_SERVICE', async () => {
      const providerId = 'provider-occupancy-test';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.countByProvider') return Promise.resolve(30);
        if (pattern.cmd === 'contract.statusDistribution') return Promise.resolve({ ACTIVE: 25 });
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValue({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Bạn có 5 phòng trống trên tổng số 30 phòng (tỷ lệ 83.3%).',
                        actionIntent: {
                          title: 'Xem quản lý phòng',
                          targetRoute: '/provider/properties',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      // 1. PROPERTY_MANAGER
      const pmRes = await service.performSemanticAiQuery(
        providerId,
        'Tình trạng phòng trống hiện tại?',
        [],
        'PROPERTY_MANAGER',
      );
      expect(pmRes.isAiTriggered).toBe(true);
      expect(pmRes.answer).toContain('5 phòng trống');
      const pmBody = (postSpy.mock.calls[0][1] as any)?.contents?.[0]?.parts?.[0]?.text || '';
      expect(pmBody).toContain('"occupancySummary"');
      expect(pmBody).toContain('"totalRooms":30');
      expect(pmBody).toContain('"vacantRooms":5');

      postSpy.mockClear();
      mockProxy.send.mockClear();

      // 2. EXTERNAL_SERVICE
      await service.performSemanticAiQuery(
        providerId,
        'Tình trạng phòng trống hiện tại?',
        [],
        'EXTERNAL_SERVICE',
      );
      const extBody = (postSpy.mock.calls[0][1] as any)?.contents?.[0]?.parts?.[0]?.text || '';
      expect(extBody).not.toContain('"occupancySummary"');
      expect(mockProxy.send).not.toHaveBeenCalledWith(
        mockCatalogClient,
        { cmd: 'catalog.rooms.countByProvider' },
        expect.anything(),
        undefined,
        expect.anything(),
      );
    });

    it('populates full operational facts across meters, violations, blacklist, and pending signatures', async () => {
      const providerId = 'provider-full-domains';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'contract.statusDistribution') {
          return Promise.resolve({ ACTIVE: 10, PENDING_SIGNATURE: 4, DRAFT: 1 });
        }
        if (pattern.cmd === 'catalog.rooms.countByProvider') return Promise.resolve(15);
        if (pattern.cmd === 'billing.meters.dashboardStats') {
          return Promise.resolve({ totalMeters: 20, recordedMeters: 18 });
        }
        if (pattern.cmd === 'provider.violations.count') return Promise.resolve(2);
        if (pattern.cmd === 'contracts.restrictions.find') {
          return Promise.resolve([{ id: 'rest-1', customerId: 'cust-bad' }]);
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValue({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Có 4 hợp đồng chờ ký và 2 công tơ chưa chốt số.',
                        actionIntent: {
                          title: 'Duyệt hợp đồng',
                          targetRoute: '/provider/contracts?status=PENDING_SIGNATURE',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Có hợp đồng nào chờ ký không?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      expect(res.actionIntent?.targetRoute).toBe('/provider/contracts?status=PENDING_SIGNATURE');
      const promptText = (postSpy.mock.calls[0][1] as any)?.contents?.[0]?.parts?.[0]?.text || '';
      expect(promptText).toContain('"pendingSignatureCount":4');
      expect(promptText).toContain('"meterReadingSummary"');
      expect(promptText).toContain('"unrecordedMeters":2');
      expect(promptText).toContain('"violationsSummary"');
      expect(promptText).toContain('"reportedCount":2');
      expect(promptText).toContain('"customerRestrictionsSummary"');
      expect(promptText).toContain('"activeBlacklistedCount":1');
    });
  });

  describe('Reversible Pseudonymization Vault & Function Calling Tools', () => {
    it('detokenizes customer name and direct item route from Vault without leaking PII to LLM', async () => {
      const providerId = 'provider-vault-test';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'contract.expiring') {
          return Promise.resolve([
            {
              id: 'c-exp-123',
              contractNumber: 'HD-999',
              customerName: 'Nguyễn Văn An Toàn',
              endDate: '2026-12-15T00:00:00Z',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValue({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Hợp đồng của [[TENANT_1]] tại phòng 302 sắp hết hạn.',
                        actionIntent: {
                          title: 'Xem chi tiết',
                          targetRoute: '[[ROUTE_CTR_1]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Hợp đồng nào sắp hết hạn?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      // 1. LLM payload must NEVER contain real customer name
      const requestPayload = JSON.stringify(postSpy.mock.calls[0][1]);
      expect(requestPayload).not.toContain('Nguyễn Văn An Toàn');
      expect(requestPayload).toContain('[[TENANT_1]]');
      expect(requestPayload).toContain('[[ROUTE_CTR_1]]');

      // 2. Gateway hydrates tokens back into real customer name and direct deep link
      expect(res.answer).toBe('Hợp đồng của Nguyễn Văn An Toàn tại phòng 302 sắp hết hạn.');
      expect(res.actionIntent?.targetRoute).toBe('/provider/contracts/c-exp-123');
      expect(res.actionIntent?.title).toContain('HD-999');
    });

    it('executes query_provider_data for PROPERTIES_ROOMS on demand, tokenizes data, and de-tokenizes final response', async () => {
      const providerId = 'provider-tool-test';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            {
              id: 'room-302-id',
              roomNumber: '302',
              status: 'OCCUPIED',
              floor: { block: { property: { id: 'prop-1' } } },
            },
          ]);
        }
        if (pattern.cmd === 'contracts.findActiveByRoomIds') {
          return Promise.resolve([
            {
              id: 'c-active-302',
              customerName: 'Lê Hoàng Long',
              contractNumber: 'HD-302',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      // Turn 1 returns functionCall, Turn 2 returns final answer
      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'PROPERTIES_ROOMS',
                          queryType: 'DETAILS',
                          keyword: '302',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Phòng 302 hiện đang cho thuê bởi [[TENANT_ROOM_room-302-id]].',
                        actionIntent: {
                          title: 'Xem hợp đồng',
                          targetRoute: '[[ROUTE_CTR_ROOM_room-302-id]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Ai đang ở phòng 302?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      expect(postSpy).toHaveBeenCalledTimes(2);

      // Verify second turn payload sent tool result with tokenized customer name
      const secondTurnBody = postSpy.mock.calls[1][1] as any;
      const fnResponseTurn = secondTurnBody.contents.find(
        (c: any) => c.parts?.[0]?.functionResponse,
      );
      expect(fnResponseTurn).toBeDefined();
      expect(fnResponseTurn.role).toBe('user');
      expect(fnResponseTurn.parts[0].functionResponse.name).toBe('query_provider_data');
      expect(fnResponseTurn.parts[0].functionResponse.response.found).toBe(true);
      // Tool output passed to Gemini must be tokenized, not leaking PII
      expect(JSON.stringify(fnResponseTurn)).not.toContain('Lê Hoàng Long');
      expect(JSON.stringify(fnResponseTurn)).toContain('[[TENANT_ROOM_room-302-id]]');
      // Second turn config allows autonomous follow-up tool chaining (AUTO mode)
      expect(secondTurnBody.tool_config).toEqual({
        function_calling_config: { mode: 'AUTO' },
      });

      // Final response hydrated by Gateway
      expect(res.answer).toBe('Phòng 302 hiện đang cho thuê bởi Lê Hoàng Long.');
      expect(res.actionIntent?.targetRoute).toBe('/provider/contracts/c-active-302');
    });

    it('executes query_provider_data for BILLING_INVOICES, finds invoices, and de-tokenizes response to direct billing link', async () => {
      const providerId = 'provider-bill-tool-test';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [
              {
                id: 'inv-unpaid-99',
                invoiceNumber: 'INV-99',
                total: 2500000,
                status: 'UNPAID',
                customerName: 'Phạm Minh Tuấn',
              },
            ],
          });
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'BILLING_INVOICES',
                          queryType: 'SEARCH',
                          keyword: 'Phạm Minh Tuấn',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Tìm thấy hóa đơn chưa thanh toán của [[TENANT_INV_1]] số tiền 2.500.000đ.',
                        actionIntent: {
                          title: 'Xem hóa đơn',
                          targetRoute: '[[ROUTE_INV_1]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Khách Phạm Minh Tuấn còn nợ bao nhiêu tiền?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      expect(res.answer).toContain('Phạm Minh Tuấn');
      expect(res.answer).toContain('2.500.000đ');
      expect(res.actionIntent?.targetRoute).toContain('/provider/billing?search=INV-99');
    });

    it('executes universal query_provider_data for CUSTOMERS_BLACKLIST with automatic PII scrubbing', async () => {
      const providerId = 'provider-blacklist-tool';
      mockProxy.send.mockImplementation((client: any, pattern: any, payload: any) => {
        expect(payload.providerId).toBe(providerId); // Invariant: strict server-side provider scoping
        if (pattern.cmd === 'contracts.restrictions.find') {
          return Promise.resolve([
            {
              id: 'rest-99',
              customerName: 'Hoàng Thị Bích',
              reason: 'Làm hư hại tài sản và nợ tiền, liên hệ 0912345678 hoặc bich@test.com',
              status: 'ACTIVE',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'CUSTOMERS_BLACKLIST',
                          queryType: 'LIST_FILTER',
                          filters: { status: 'ACTIVE' },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Khách hàng [[TENANT_REST_1]] đang trong danh sách đen do vi phạm.',
                        actionIntent: {
                          title: 'Xem danh sách đen',
                          targetRoute: '[[ROUTE_BLACKLIST_1]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Có khách nào trong danh sách đen không?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      expect(postSpy).toHaveBeenCalledTimes(2);

      // Verify that phone number and email were reversibly tokenized before being passed to LLM
      const secondTurnBody = postSpy.mock.calls[1][1] as any;
      const fnResponseTurn = secondTurnBody.contents.find(
        (c: any) => c.parts?.[0]?.functionResponse,
      );
      expect(fnResponseTurn.role).toBe('user');
      const sentToolResult = JSON.stringify(fnResponseTurn);
      expect(sentToolResult).not.toContain('0912345678');
      expect(sentToolResult).not.toContain('bich@test.com');
      expect(sentToolResult).toContain('[[PHONE_1]]');
      expect(sentToolResult).toContain('[[EMAIL_1]]');
      expect(sentToolResult).toContain('[[TENANT_REST_1]]');

      // Hydrated result for user has real name and blacklist route
      expect(res.answer).toBe('Khách hàng Hoàng Thị Bích đang trong danh sách đen do vi phạm.');
      expect(res.actionIntent?.targetRoute).toBe('/provider/customers?tab=blacklist');
    });

    it('executes universal query_provider_data for SERVICES_CATALOG and routes to catalog search', async () => {
      const providerId = 'provider-service-tool';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'services.find') {
          return Promise.resolve({
            data: [
              {
                id: 'svc-laundry',
                name: 'Giặt ủi cao cấp',
                price: 25000,
                status: 'ACTIVE',
                category: { name: 'Vệ sinh' },
              },
            ],
          });
        }
        return Promise.resolve([]);
      });

      jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'SERVICES_CATALOG',
                          queryType: 'SEARCH',
                          keyword: 'giặt ủi',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Dịch vụ Giặt ủi cao cấp có giá 25.000đ/lượt.',
                        actionIntent: {
                          title: 'Xem bảng giá dịch vụ',
                          targetRoute: '[[ROUTE_SVC_1]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Giá dịch vụ giặt ủi bao nhiêu?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      expect(res.answer).toContain('25.000đ');
      expect(res.actionIntent?.targetRoute).toContain('/provider/catalog?search=Gi%E1%BA%B7t%20%E1%BB%A7i%20cao%20c%E1%BA%A5p');
    });

    it('executes PROPERTIES_ROOMS with STATISTICS queryType and parses JSON wrapped in surrounding prose', async () => {
      const providerId = 'provider-stats-tool';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.countByProvider') return Promise.resolve(20);
        if (pattern.cmd === 'contract.statusDistribution') return Promise.resolve({ ACTIVE: 15 });
        return Promise.resolve([]);
      });

      jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'PROPERTIES_ROOMS',
                          queryType: 'STATISTICS',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: 'Dưới đây là thống kê phòng:\n```json\n{"answer":"Tổng số 20 phòng, hiện có 5 phòng trống (tỷ lệ lấp đầy 75%).","actionIntent":{"title":"Quản lý phòng","targetRoute":"/provider/properties"}}\n```\nHy vọng giúp ích cho bạn!',
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Thống kê tình hình phòng trống và tỷ lệ lấp đầy?',
        [],
        'PROPERTY_MANAGER',
      );

      expect(res.isAiTriggered).toBe(true);
      expect(res.answer).toContain('5 phòng trống');
      expect(res.answer).toContain('tỷ lệ lấp đầy 75%');
      expect(res.actionIntent?.targetRoute).toBe('/provider/properties');
    });

    it('scrubs contact PII from the user query and drops non-allowlisted tool status filters', async () => {
      const providerId = 'provider-query-pii';
      const contractFindPayloads: any[] = [];
      mockProxy.send.mockImplementation((client: any, pattern: any, payload: any) => {
        if (pattern.cmd === 'contract.find') contractFindPayloads.push(payload);
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'CONTRACTS',
                          queryType: 'LIST_FILTER',
                          filters: { status: "ACTIVE' OR 1=1" },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'x'.repeat(900),
                        actionIntent: { title: 'y'.repeat(200), targetRoute: '/provider/contracts' },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Hợp đồng của khách 0912345678 email a.b@test.com thế nào?',
        [],
        'PROPERTY_MANAGER',
      );

      const firstBody = JSON.stringify(postSpy.mock.calls[0][1]);
      expect(firstBody).not.toContain('0912345678');
      expect(firstBody).not.toContain('a.b@test.com');
      expect(firstBody).toContain('[[PHONE_1]]');
      expect(firstBody).toContain('[[EMAIL_1]]');
      // Invalid status from model is never forwarded as a filter
      expect(contractFindPayloads).toHaveLength(0);
      expect(res.answer?.length).toBeLessThanOrEqual(500);
      expect(res.actionIntent?.title.length).toBeLessThanOrEqual(60);
    });

    it('automatically recognizes known customer name in user query and replaces with entity token before sending to LLM', async () => {
      const providerId = 'provider-query-name-token';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'contract.expiring') {
          return Promise.resolve([
            {
              id: 'c-exp-777',
              contractNumber: 'HD-777',
              customerName: 'Nguyễn Văn An Toàn',
              endDate: '2026-12-30T00:00:00Z',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Hợp đồng của [[TENANT_1]] tại phòng 302 sắp hết hạn vào ngày 30/12/2026.',
                        actionIntent: {
                          title: 'Xem hợp đồng',
                          targetRoute: '[[ROUTE_CTR_1]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      // User types real customer name in question
      const res = await service.performSemanticAiQuery(
        providerId,
        'Hợp đồng của Nguyễn Văn An Toàn phòng 302 sắp hết hạn chưa?',
        [],
        'PROPERTY_MANAGER',
      );

      // 1. LLM payload must NEVER contain the real customer name "Nguyễn Văn An Toàn"
      const requestPayload = JSON.stringify(postSpy.mock.calls[0][1]);
      expect(requestPayload).not.toContain('Nguyễn Văn An Toàn');
      expect(requestPayload).toContain('[[TENANT_1]]');

      // 2. Gateway hydrates the token back into the real name for the user
      expect(res.isAiTriggered).toBe(true);
      expect(res.answer).toBe('Hợp đồng của Nguyễn Văn An Toàn tại phòng 302 sắp hết hạn vào ngày 30/12/2026.');
      expect(res.actionIntent?.targetRoute).toBe('/provider/contracts/c-exp-777');
    });

    it('tokenizes all PII types (phone, email, CCCD, bank account, tax ID), resolves tokens for tool RPC, and hydrates in final answer', async () => {
      const providerId = 'provider-universal-pii-vault';
      let capturedBillingSearchKeyword = '';

      mockProxy.send.mockImplementation((client: any, pattern: any, payload: any) => {
        if (pattern.cmd === 'billing.invoices.find') {
          capturedBillingSearchKeyword = payload?.query?.search || '';
          return Promise.resolve({
            data: [
              {
                id: 'inv-pii-789',
                invoiceNumber: 'INV-789',
                total: 2500000,
                status: 'UNPAID',
                customerName: 'Vũ Thị Mai',
              },
            ],
          });
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'BILLING_INVOICES',
                          queryType: 'SEARCH',
                          keyword: '[[PHONE_1]]',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Khách hàng [[TENANT_INV_1]] (SĐT: [[PHONE_1]], CCCD: [[CCCD_1]]) còn hóa đơn nợ 2.500.000 đ.',
                        actionIntent: {
                          title: 'Xem hóa đơn',
                          targetRoute: '[[ROUTE_INV_1]]',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const res = await service.performSemanticAiQuery(
        providerId,
        'Kiểm tra hóa đơn nợ của SĐT 0912345678 CCCD 001202001234 stk 1903456789012',
        [],
        'PROPERTY_MANAGER',
      );

      // 1. First turn payload sent to Gemini must NOT contain real phone, CCCD, or bank account
      const firstTurnPayload = JSON.stringify(postSpy.mock.calls[0][1]);
      expect(firstTurnPayload).not.toContain('0912345678');
      expect(firstTurnPayload).not.toContain('001202001234');
      expect(firstTurnPayload).not.toContain('1903456789012');
      expect(firstTurnPayload).toContain('[[PHONE_1]]');
      expect(firstTurnPayload).toContain('[[CCCD_1]]');
      expect(firstTurnPayload).toContain('[[BANK_1]]');

      // 2. Gateway resolved [[PHONE_1]] back to real phone '0912345678' for internal billing RPC
      expect(capturedBillingSearchKeyword).toBe('0912345678');

      // 3. Second turn tool output sent to Gemini must NOT contain customer name 'Vũ Thị Mai'
      const secondTurnPayload = JSON.stringify(postSpy.mock.calls[1][1]);
      expect(secondTurnPayload).not.toContain('Vũ Thị Mai');
      expect(secondTurnPayload).toContain('[[TENANT_INV_1]]');

      // 4. Gateway hydrates all tokens back to real values for the Provider
      expect(res.isAiTriggered).toBe(true);
      expect(res.answer).toBe('Khách hàng Vũ Thị Mai (SĐT: 0912345678, CCCD: 001202001234) còn hóa đơn nợ 2.500.000 đ.');
      expect(res.actionIntent?.targetRoute).toContain('/provider/billing?search=INV-789');
    });
  });

  describe('Universal Bidirectional Reversible PII Vault (tokenizePiiWithVault)', () => {
    it('accurately tokenizes phone, email, CCCD/CMND, bank accounts, and tax IDs into reversible tokens', () => {
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const text =
        'Khách có SĐT 0987654321 email user.name@domain.vn CCCD 001202009999 stk 9876543210123456 mst 0101234567';
      const tokenized = tokenizePiiWithVault(text, vault);

      expect(tokenized).not.toContain('0987654321');
      expect(tokenized).not.toContain('user.name@domain.vn');
      expect(tokenized).not.toContain('001202009999');
      expect(tokenized).not.toContain('9876543210123456');
      expect(tokenized).not.toContain('0101234567');

      expect(tokenized).toContain('[[PHONE_1]]');
      expect(tokenized).toContain('[[EMAIL_1]]');
      expect(tokenized).toContain('[[CCCD_1]]');
      expect(tokenized).toContain('[[BANK_1]]');
      expect(tokenized).toContain('[[TAX_1]]');

      expect(vault.tokenToName.get('[[PHONE_1]]')).toBe('0987654321');
      expect(vault.tokenToName.get('[[EMAIL_1]]')).toBe('user.name@domain.vn');
      expect(vault.tokenToName.get('[[CCCD_1]]')).toBe('001202009999');
      expect(vault.tokenToName.get('[[BANK_1]]')).toBe('9876543210123456');
      expect(vault.tokenToName.get('[[TAX_1]]')).toBe('0101234567');
    });

    it('reuses existing tokens when the same PII appears multiple times', () => {
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const text = 'Gọi số 0912345678 hoặc gửi SMS tới 0912345678 email test@domain.com và test@domain.com';
      const tokenized = tokenizePiiWithVault(text, vault);

      expect(tokenized).toBe(
        'Gọi số [[PHONE_1]] hoặc gửi SMS tới [[PHONE_1]] email [[EMAIL_1]] và [[EMAIL_1]]',
      );
      expect(vault.tokenToName.size).toBe(2);
    });
  });

  describe('Parallel Function Calling & Service Name Enrichment', () => {
    it('executes multiple tool calls in parallel for compound queries and provides service names', async () => {
      const providerId = 'provider-compound-test';
      const postSpy = jest.spyOn(service['httpClient'], 'post');

      // Mock microservices responses
      mockProxy.send.mockImplementation((client: any, pattern: any, data: any) => {
        if (pattern.cmd === 'contracts.search') {
          return Promise.resolve([
            {
              id: 'ctr-123',
              contractNumber: 'HD-DV-001',
              status: 'ACTIVE',
              customerName: 'Nguyễn Văn An',
              roomName: 'P301',
              services: [
                { serviceName: 'Dọn phòng định kỳ', price: 200000 },
                { serviceName: 'Giặt ủi', price: 150000 },
              ],
            },
          ]);
        }
        if (pattern.cmd === 'contracts.violations.search') {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      });

      // Turn 1 returns 2 parallel function calls (CONTRACTS + VIOLATIONS_DISPUTES)
      postSpy.mockResolvedValueOnce({
        status: 200,
        data: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      id: 'call_contracts_1',
                      name: 'query_provider_data',
                      args: { domain: 'CONTRACTS', queryType: 'SEARCH', keyword: 'Nguyễn Văn An' },
                    },
                  },
                  {
                    functionCall: {
                      id: 'call_violations_2',
                      name: 'query_provider_data',
                      args: { domain: 'VIOLATIONS_DISPUTES', queryType: 'SEARCH', keyword: 'Nguyễn Văn An' },
                    },
                  },
                ],
              },
            },
          ],
        },
      } as any);

      // Turn 2 returns synthesized text answering both parts
      postSpy.mockResolvedValueOnce({
        status: 200,
        data: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      answer:
                        'Khách [[TENANT_CTR_1]] đang sử dụng dịch vụ Dọn phòng định kỳ, Giặt ủi tại phòng P301 theo hợp đồng HD-DV-001 và hiện không có ghi nhận vi phạm nào.',
                      actionIntent: {
                        title: 'Xem hợp đồng',
                        targetRoute: '[[ROUTE_CTR_1]]',
                      },
                    }),
                  },
                ],
              },
            },
          ],
        },
      } as any);

      const res = await service.search(
        providerId,
        {
          q: 'Khách Nguyễn Văn An đang dùng dịch vụ gì và có vi phạm gì không?',
          mode: SearchMode.SEMANTIC,
        },
        'PROPERTY_MANAGER',
      );

      // Check that Turn 2 request body had both tool responses
      expect(postSpy).toHaveBeenCalledTimes(2);
      const turn2Body = postSpy.mock.calls[1][1] as any;

      // Model turn contains both functionCalls
      const modelTurn = turn2Body.contents.find((c: any) => c.role === 'model');
      expect(modelTurn.parts.length).toBe(2);

      // User turn contains both functionResponses
      const userTurn = turn2Body.contents.find((c: any) => c.role === 'user' && Array.isArray(c.parts) && c.parts[0]?.functionResponse);
      expect(userTurn.parts.length).toBe(2);
      expect(userTurn.parts[0].functionResponse.id).toBe('call_contracts_1');
      expect(userTurn.parts[0].functionResponse.response.items[0].services).toEqual([
        'Dọn phòng định kỳ',
        'Giặt ủi',
      ]);
      expect(userTurn.parts[0].functionResponse.response.items[0].room).toBe('P301');
      expect(userTurn.parts[1].functionResponse.id).toBe('call_violations_2');
      expect(userTurn.parts[1].functionResponse.response.count).toBe(0);

      // Gateway de-tokenizes response to real customer name and route
      expect(res.aiSummary.answer).toContain('Nguyễn Văn An');
      expect(res.aiSummary.answer).toContain('Dọn phòng định kỳ, Giặt ủi');
      expect(res.aiSummary.answer).toContain('không có ghi nhận vi phạm nào');
      expect(res.aiSummary.actionIntent?.targetRoute).toBe('/provider/contracts/ctr-123');
    });

    it('executes atomic tools get_customer_active_services and get_customer_violations_and_disputes directly with fallback room service', async () => {
      const providerId = 'provider-atomic-tools-test';
      const postSpy = jest.spyOn(service['httpClient'], 'post');

      mockProxy.send.mockImplementation((client: any, pattern: any, payload: any) => {
        if (pattern.cmd === 'contracts.search') {
          return Promise.resolve([
            {
              id: 'ctr-room-101',
              contractNumber: 'YCDV-2026-0001',
              customerName: 'Nguyễn Văn An',
              roomName: 'P.101',
              status: 'ACTIVE',
              services: [], // No explicit add-on services: should fallback to "Thuê phòng P.101"
            },
          ]);
        }
        if (pattern.cmd === 'contracts.violations.search') {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      });

      // Turn 1 returns calls to atomic tools
      postSpy.mockResolvedValueOnce({
        data: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      id: 'call_atomic_svc_1',
                      name: 'get_customer_active_services',
                      args: { customerKeyword: 'Nguyễn Văn An' },
                    },
                  },
                  {
                    functionCall: {
                      id: 'call_atomic_viol_2',
                      name: 'get_customer_violations_and_disputes',
                      args: { customerKeyword: 'Nguyễn Văn An' },
                    },
                  },
                ],
              },
            },
          ],
        },
      } as any);

      // Turn 2 returns final answer
      postSpy.mockResolvedValueOnce({
        data: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      answer:
                        'Khách [[TENANT_CTR_1]] đang sử dụng dịch vụ Thuê phòng P.101 theo hợp đồng YCDV-2026-0001 và không có vi phạm nào.',
                      actionIntent: {
                        title: 'Xem hợp đồng',
                        targetRoute: '[[ROUTE_CTR_1]]',
                      },
                    }),
                  },
                ],
              },
            },
          ],
        },
      } as any);

      const res = await service.search(
        providerId,
        {
          q: 'Khách Nguyễn Văn An đang dùng dịch vụ gì và có vi phạm gì không?',
          mode: SearchMode.SEMANTIC,
        },
        'PROPERTY_MANAGER',
      );

      expect(postSpy).toHaveBeenCalledTimes(2);
      const turn2Body = postSpy.mock.calls[1][1] as any;
      const userTurn = turn2Body.contents.find(
        (c: any) => c.role === 'user' && Array.isArray(c.parts) && c.parts[0]?.functionResponse,
      );

      // Verify atomic tool responses
      const svcResp = userTurn.parts.find(
        (p: any) => p.functionResponse?.name === 'get_customer_active_services',
      ).functionResponse.response;
      expect(svcResp.verifiedStatus).toBe('DANG_CO_HOP_DONG');
      expect(svcResp.activeServices).toContain('Thuê phòng P.101');

      const violResp = userTurn.parts.find(
        (p: any) => p.functionResponse?.name === 'get_customer_violations_and_disputes',
      ).functionResponse.response;
      expect(violResp.hasViolations).toBe(false);
      expect(violResp.verifiedStatus).toBe('HOAN_TOAN_KHONG_CO_VI_PHAM');

      // Hydrated answer
      expect(res.aiSummary.answer).toContain('Nguyễn Văn An');
      expect(res.aiSummary.answer).toContain('Thuê phòng P.101');
      expect(res.aiSummary.actionIntent?.targetRoute).toBe('/provider/contracts/ctr-room-101');
    });

    it('strips extraneous parenthesized names from answer to prevent hallucination', () => {
      const vault: any = {
        tokenToName: new Map([['[[TENANT_1]]', 'Võ Thị Bích Thảo']]),
        tokenToRoute: new Map(),
      };

      const rawAiResult: any = {
        answer: 'Khách [[TENANT_1]] (Đỗ Thanh Hằng) hiện không có vi phạm nào.',
        actionIntent: {
          title: 'Quản lý hợp đồng',
          targetRoute: '/provider/contracts',
        },
      };

      const result = (service as any).deTokenizeResponse(rawAiResult, vault);
      expect(result.answer).toBe('Khách Võ Thị Bích Thảo hiện không có vi phạm nào.');
      expect(result.answer).not.toContain('Đỗ Thanh Hằng');
    });

    it('returns specific unrecorded rooms when querying METERS_READINGS', async () => {
      const providerId = 'provider-meters-specific-test';
      mockProxy.send.mockImplementation((client: any, pattern: any) => {
        if (pattern.cmd === 'billing.meters.dashboardStats') {
          return Promise.resolve({
            totalMeters: 6,
            recordedMeters: 4,
            recordedRoomIds: ['room-1', 'room-2'],
          });
        }
        if (pattern.cmd === 'contracts.find') {
          return Promise.resolve([
            { roomId: 'room-1', roomName: '101' },
            { roomId: 'room-2', roomName: '102' },
            { roomId: 'room-3', roomName: '103' },
          ]);
        }
        return Promise.resolve([]);
      });

      const toolResult = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'METERS_READINGS', queryType: 'STATISTICS' },
        providerId,
      );

      expect(toolResult.unrecordedMeters).toBe(2);
      expect(toolResult.unrecordedRooms).toEqual(['103']);
      expect(toolResult.summary).toContain('103');
    });

    it('enriches unpaid invoices with resolved customer names instead of leaking fallback Khách nợ', async () => {
      const providerId = 'provider-invoices-enrich';
      const vault: any = {
        tokenToName: new Map<string, string>(),
        tokenToRoute: new Map<string, { route: string; title?: string }>(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({
            data: [
              {
                id: 'inv-001',
                invoiceNumber: 'HDCOC-202611-00002',
                total: 16000000,
                status: 'UNPAID',
                customerId: 'cust-id-an',
              },
            ],
          });
        }
        if (pattern.cmd === 'provider.identities.batch') {
          return Promise.resolve([
            { id: 'cust-id-an', fullName: 'Nguyễn Văn An' },
          ]);
        }
        return Promise.resolve([]);
      });

      const toolResult = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'BILLING_INVOICES', queryType: 'SEARCH' },
        providerId,
        vault,
      );

      expect(toolResult.items.length).toBe(1);
      expect(toolResult.items[0].tenantRef).toBe('[[TENANT_INV_1]]');
      expect(vault.tokenToName.get('[[TENANT_INV_1]]')).toBe('Nguyễn Văn An');
      expect(vault.tokenToName.get('[[TENANT_INV_1]]')).not.toContain('Khách nợ');
      expect(toolResult.summary).toContain('HDCOC-202611-00002');
    });

    it('enriches violation cases with customer name and contract number in VIOLATIONS_DISPUTES', async () => {
      const providerId = 'provider-violation-enrich';
      const vault: any = {
        tokenToName: new Map<string, string>(),
        tokenToRoute: new Map<string, { route: string; title?: string }>(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.violations.search') {
          return Promise.resolve([
            {
              id: 'case-25',
              status: 'REPORTED',
              description: 'Nhân viên vệ sinh tự ý hủy lịch',
              contract: {
                contractNumber: 'HD-DV-0136',
                customerId: 'cust-id-thao',
              },
            },
          ]);
        }
        if (pattern.cmd === 'provider.identities.batch') {
          return Promise.resolve([
            { id: 'cust-id-thao', fullName: 'Võ Thị Bích Thảo' },
          ]);
        }
        return Promise.resolve([]);
      });

      const toolResult = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'VIOLATIONS_DISPUTES', queryType: 'SEARCH' },
        providerId,
        vault,
      );

      expect(toolResult.items.length).toBe(1);
      expect(toolResult.items[0].tenantRef).toBe('[[TENANT_VIOL_1]]');
      expect(toolResult.items[0].contractNumber).toBe('HD-DV-0136');
      expect(vault.tokenToName.get('[[TENANT_VIOL_1]]')).toBe('Võ Thị Bích Thảo');
      expect(toolResult.summary).toContain('[[TENANT_VIOL_1]]');
      expect(toolResult.summary).toContain('HD-DV-0136');
    });

    it('returns specific room meter reading details and consumption when querying METERS_READINGS with room keyword', async () => {
      const providerId = 'provider-meter-room';
      const vault: any = {
        tokenToName: new Map<string, string>(),
        tokenToRoute: new Map<string, { route: string; title?: string }>(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            { id: 'room-uuid-101', roomNumber: '101' },
          ]);
        }
        if (pattern.cmd === 'billing.meters.grouped') {
          return Promise.resolve({
            'room-uuid-101': [
              {
                meter: { id: 'm-elec', serviceName: 'Đồng hồ điện', unit: 'kWh' },
                currentReading: { value: 1250 },
                previousReading: { value: 1130 },
              },
              {
                meter: { id: 'm-water', serviceName: 'Đồng hồ nước', unit: 'm³' },
                currentReading: { value: 85 },
                previousReading: { value: 77 },
              },
            ],
          });
        }
        return Promise.resolve([]);
      });

      const toolResult = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'METERS_READINGS', queryType: 'DETAILS', keyword: '101' },
        providerId,
        vault,
      );

      expect(toolResult.domain).toBe('METERS_READINGS');
      expect(toolResult.roomNumber).toBe('101');
      expect(toolResult.isRecorded).toBe(true);
      expect(toolResult.meters.length).toBe(2);
      expect(toolResult.meters[0].consumption).toBe(120);
      expect(toolResult.meters[1].consumption).toBe(8);
      expect(toolResult.summary).toContain('Phòng 101');
      expect(toolResult.summary).toContain('Đồng hồ điện: chỉ số mới 1250 kWh (tiêu thụ 120 kWh)');
      expect(toolResult.summary).toContain('Đồng hồ nước: chỉ số mới 85 m³ (tiêu thụ 8 m³)');
    });

    it('handles relative time keyword "sắp hết hạn" by querying EXPIRING contracts', async () => {
      const providerId = 'provider-expiring';
      const vault: any = {
        tokenToName: new Map<string, string>(),
        tokenToRoute: new Map<string, { route: string; title?: string }>(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contract.expiring') {
          return Promise.resolve([
            {
              id: 'ctr-exp-1',
              contractNumber: 'HD-EXP-001',
              status: 'ACTIVE',
              roomName: 'P.205',
              depositAmount: 6000000,
              startDate: '2026-01-01',
              endDate: '2026-12-15',
              customerName: 'Trần Văn Cảnh',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const toolResult = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'CONTRACTS', queryType: 'SEARCH', keyword: 'sắp hết hạn' },
        providerId,
        vault,
      );

      expect(toolResult.domain).toBe('CONTRACTS');
      expect(toolResult.items.length).toBe(1);
      expect(toolResult.items[0].contractNumber).toBe('HD-EXP-001');
      expect(toolResult.items[0].room).toBe('P.205');
      expect(toolResult.summary).toContain('HD-EXP-001');
      expect(toolResult.summary).toContain('hết hạn: 15/12/2026');
    });

    it('enriches room status with property name, room type, and area', async () => {
      const providerId = 'provider-room-rich';
      const vault: any = {
        tokenToName: new Map<string, string>(),
        tokenToRoute: new Map<string, { route: string; title?: string }>(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            {
              id: 'room-101',
              roomNumber: '101',
              status: 'VACANT',
              roomType: {
                typeName: 'Studio Ban Công',
                area: 32,
                maxOccupancy: 2,
                property: { propertyName: 'Tòa Green House' },
              },
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const toolResult = await (service as any).executeFunctionCall(
        'get_room_and_property_status',
        { roomNumber: '101' },
        providerId,
        vault,
      );

      expect(toolResult.found).toBe(true);
      expect(toolResult.propertyName).toBe('Tòa Green House');
      expect(toolResult.roomType).toBe('Studio Ban Công');
      expect(toolResult.area).toBe(32);
      expect(toolResult.summary).toContain('thuộc Tòa Green House');
      expect(toolResult.summary).toContain('loại Studio Ban Công, 32m²');
      expect(toolResult.summary).toContain('đang trống, sẵn sàng cho thuê');
    });

    it('filters blacklist by keyword to confirm if customer is restricted or not', async () => {
      const providerId = 'provider-blacklist-check';
      const vault: any = {
        tokenToName: new Map<string, string>(),
        tokenToRoute: new Map<string, { route: string; title?: string }>(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.restrictions.find') {
          return Promise.resolve([
            {
              id: 'rest-1',
              customerName: 'Hoàng Văn Thắng',
              customerPhone: '0988776655',
              reason: 'Tự ý đập phá tài sản phòng trọ',
              startAt: '2026-10-15',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      // 1. Matched customer
      const matchedRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'CUSTOMERS_BLACKLIST', queryType: 'SEARCH', keyword: 'Hoàng Văn Thắng' },
        providerId,
        vault,
      );
      expect(matchedRes.isBlacklisted).toBe(true);
      expect(matchedRes.items.length).toBe(1);
      expect(matchedRes.summary).toContain('Tự ý đập phá tài sản');

      // 2. Unmatched customer
      const unmatchedRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'CUSTOMERS_BLACKLIST', queryType: 'SEARCH', keyword: 'Lê Văn An' },
        providerId,
        vault,
      );
      expect(unmatchedRes.isBlacklisted).toBe(false);
      expect(unmatchedRes.items.length).toBe(0);
      expect(unmatchedRes.summary).toContain('Hiện không có khách hàng nào trong danh sách đen');
    });

    it('returns all-time and monthly metrics when querying FINANCIAL_REVENUE', async () => {
      const providerId = 'provider-rev-1';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'billing.invoices.dashboardStats') {
          return Promise.resolve({
            monthlyRevenue: 83271600,
            unpaidRevenue: 66433200,
            allTimeRevenue: 250000000,
            allTimePaidRevenue: 183566800,
            totalInvoicesCount: 12,
            paidInvoicesCount: 8,
            unpaidInvoicesCount: 4,
            availableBalance: 83566800,
          });
        }
        if (pattern.cmd === 'billing.invoices.revenueGrowth') {
          return Promise.resolve([
            { month: 'T11', total: 70000000 },
            { month: 'T12', total: 83271600 },
          ]);
        }
        return Promise.resolve(null);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'FINANCIAL_REVENUE', queryType: 'STATISTICS', keyword: '' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Tổng doanh thu của doanh nghiệp từ đầu đến hiện tại',
      );

      expect(res.domain).toBe('FINANCIAL_REVENUE');
      expect(res.primaryRequestedMetric).toBe('TỔNG DOANH THU TỪ ĐẦU ĐẾN HIỆN TẠI');
      expect(res.allTimeRevenueVnd).toBe(250000000);
      expect(res.allTimePaidRevenueVnd).toBe(183566800);
      expect(res.monthlyRevenueVnd).toBe(83271600);
      expect(res.previousMonthRevenueVnd).toBe(70000000);
      expect(res.monthlyDeltaAmountVnd).toBe(13271600);
      expect(res.trend6Months).toHaveLength(2);
      expect(res.unpaidRevenueVnd).toBe(66433200);
      expect(res.availableBalanceVnd).toBe(83566800);
      expect(res.totalInvoicesCount).toBe(12);
      expect(res.summary).toContain('Tổng doanh thu từ đầu đến hiện tại của bạn là 250.000.000 đ');
      expect(res.summary).toContain('183.566.800 đ');
      expect(vault.tokenToRoute.has('[[ROUTE_REVENUE]]')).toBe(true);
      expect(res.guidance?.metricDefinitions?.allTimeRevenueVnd).toBeDefined();
      expect(res.guidance?.answeringRules?.[0]).toContain('BẮT BUỘC dùng con số allTimeRevenueVnd');
    });

    it('separates customer violations from provider complaints and includes guidance', async () => {
      const providerId = 'provider-viol-separation';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const mockViolations = [
        {
          id: 'v-1',
          contract: { contractNumber: 'HD-2026-0005', customerId: 'cust-1' },
          customerName: 'Võ Thị Bích Thảo',
          description: 'Chậm thanh toán tiền thuê quá 15 ngày',
          violationRule: { name: 'Chậm thanh toán', targetType: 'CUSTOMER' },
          status: 'REPORTED',
        },
        {
          id: 'v-2',
          contract: { contractNumber: 'HD-2026-0006', customerId: 'cust-2' },
          customerName: 'Hoàng Quốc Bảo',
          description: 'Gây ồn ào sau 22h đêm',
          violationRule: { name: 'Gây mất trật tự', targetType: 'CUSTOMER' },
          status: 'REPORTED',
        },
        {
          id: 'v-3',
          contract: { contractNumber: 'HD-2026-0008', customerId: 'cust-3' },
          customerName: 'Bùi Anh Tuấn',
          description: 'Chưa bàn giao chìa khóa phòng đúng hẹn',
          violationRule: { name: 'Bàn giao phòng/thiết bị', targetType: 'PROVIDER' },
          status: 'REPORTED',
        },
      ];

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.violations.search') {
          return Promise.resolve(mockViolations);
        }
        return Promise.resolve([]);
      });

      // 1. Question: "Khách hàng nào đang có vi phạm" with empty keyword but userQuery passed
      const custRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'VIOLATIONS_DISPUTES', queryType: 'SEARCH', keyword: '' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Khách hàng nào đang có vi phạm và vi phạm gì?',
      );
      expect(custRes.count).toBe(2); // Only 2 customer violations, excludes complaint against provider
      expect(custRes.totalViolations).toBe(2);
      expect(custRes.customerViolationsCount).toBe(2);
      expect(custRes.providerComplaintsCount).toBe(0);
      expect(custRes.providerComplaints).toBeUndefined(); // Excluded so LLM cannot hallucinate 5th item
      expect(custRes.summary).toContain('Có 2 khách hàng có vi phạm quy định');
      expect(custRes.guidance?.distinction).toBeDefined();

      // 2. Question: "Tôi đang bị bao nhiêu báo cáo" with empty keyword but userQuery passed
      const provRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'VIOLATIONS_DISPUTES', queryType: 'STATISTICS', keyword: '' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Tôi đang bị bao nhiêu báo cáo',
      );
      expect(provRes.count).toBe(1); // Only 1 complaint against provider
      expect(provRes.totalViolations).toBe(1);
      expect(provRes.customerViolationsCount).toBe(0);
      expect(provRes.providerComplaintsCount).toBe(1);
      expect(provRes.customerViolations).toBeUndefined(); // Excluded so LLM cannot mix them
      expect(provRes.summary).toContain('Bạn hiện đang có 1 khiếu nại/báo cáo từ khách hàng');
      expect(provRes.targetRoute).toContain('REPORTED_AGAINST_ME');
    });

    it('returns full hierarchy Property -> Block -> Floor -> RoomType -> Room and pricing for room query', async () => {
      const providerId = 'provider-hierarchy-test';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            {
              id: 'room-101',
              roomNumber: '101',
              status: 'ACTIVE',
              floor: {
                floorName: '1',
                block: {
                  blockName: 'A',
                  property: { id: 'prop-1', propertyName: 'Tòa Green House', address: '123 Cầu Giấy' },
                },
              },
              roomType: {
                typeName: 'Studio Cao Cấp',
                area: 35,
                maxOccupancy: 2,
                services: [
                  {
                    name: 'Thuê phòng Studio',
                    prices: [{ price: 5500000, unit: 'tháng' }],
                  },
                ],
              },
            },
          ]);
        }
        if (pattern.cmd === 'contracts.findActiveByRoomIds') {
          return Promise.resolve([]); // Vacant
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'PROPERTIES_ROOMS', queryType: 'SEARCH', keyword: '101' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Phòng 101 thuộc tòa nào tầng mấy giá bao nhiêu?',
      );

      expect(res.found).toBe(true);
      expect(res.type).toBe('ROOM_DETAIL');
      expect(res.propertyName).toBe('Tòa Green House');
      expect(res.blockName).toBe('A');
      expect(res.floorName).toBe('1');
      expect(res.roomType).toBe('Studio Cao Cấp');
      expect(res.area).toBe(35);
      expect(res.maxOccupancy).toBe(2);
      expect(res.referenceRentPrice).toBe(5500000);
      expect(res.rentUnit).toBe('tháng');
      expect(res.rentalStatus).toBe('AVAILABLE');
      expect(res.hierarchyBreadcrumb).toContain('Tòa Green House -> Block A -> Tầng 1 -> Loại Studio Cao Cấp -> Phòng 101');
      expect(res.summary).toContain('5.500.000 đ/tháng');
      expect(res.guidance?.hierarchy).toContain('Property (Tòa nhà / Bất động sản) -> Block (Khối nhà) -> Floor (Tầng) -> RoomType (Loại phòng) -> Room (Phòng cụ thể)');
    });

    it('queries DRAFT contracts when keyword or status indicates contract requests / chờ xử lý', async () => {
      const providerId = 'provider-draft-req';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      let capturedFindStatus = '';
      mockProxy.send.mockImplementation((_client: any, pattern: any, payload: any) => {
        if (pattern.cmd === 'contracts.find') {
          capturedFindStatus = payload?.status || '';
          return Promise.resolve([
            {
              id: 'ctr-draft-1',
              contractNumber: 'YCDV-2026-0001',
              customerName: 'Lê Minh Khôi',
              roomName: 'P.102',
              status: 'DRAFT',
              services: [{ serviceName: 'Thuê phòng tiêu chuẩn' }],
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'CONTRACTS', queryType: 'SEARCH', keyword: 'khách hàng yêu cầu hợp đồng' },
        providerId,
        vault,
      );

      expect(capturedFindStatus).toBe('DRAFT');
      expect(res.count).toBe(1);
      expect(res.items[0].status).toBe('DRAFT');
      expect(res.items[0].statusLabel).toBe('Yêu cầu mới / Chờ xử lý');
      expect(res.items[0].isPendingRequest).toBe(true);
      expect(res.items[0].isEffective).toBe(false);
      expect(res.summary).toContain('YCDV-2026-0001');
      expect(res.guidance?.statusGlossary?.DRAFT).toBeDefined();
    });

    it('returns structured SERVICE_UNAVAILABLE response when domain microservice crashes', async () => {
      const providerId = 'provider-outage-test';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      // Mock failure (service down / timeout)
      mockProxy.send.mockRejectedValue(new Error('Connection refused / ECONNREFUSED'));

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'PROPERTIES_ROOMS', queryType: 'SEARCH', keyword: 'phòng đang bảo trì' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Có phòng nào đang bảo trì không?',
      );

      expect(res.serviceStatus).toBe('SERVICE_UNAVAILABLE');
      expect(res.isServiceUnavailable).toBe(true);
      expect(res.summary).toContain('gián đoạn kết nối');
      expect(res.guidance?.answeringRules?.[0]).toContain('SỰ CỐ / GIÁN ĐOẠN KẾT NỐI');
      expect(res.guidance?.answeringRules?.[2]).toContain('TUYỆT ĐỐI KHÔNG ĐƯỢC trả lời là "không có dữ liệu"');
    });

    it('filters and returns maintenance rooms when user asks about maintenance status', async () => {
      const providerId = 'provider-maint-test';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'catalog.rooms.searchForProvider') {
          return Promise.resolve([
            {
              id: 'room-m-1',
              roomNumber: 'P.205',
              status: 'MAINTENANCE',
              floor: { block: { property: { id: 'prop-1', propertyName: 'Tòa Green House' } } },
            },
            {
              id: 'room-m-2',
              roomNumber: 'P.308',
              status: 'MAINTENANCE',
              floor: { block: { property: { id: 'prop-1', propertyName: 'Tòa Green House' } } },
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'PROPERTIES_ROOMS', queryType: 'SEARCH', keyword: 'bảo trì' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Có phòng nào đang bảo trì không?',
      );

      expect(res.found).toBe(true);
      expect(res.type).toBe('ROOMS_LIST');
      expect(res.filter).toBe('MAINTENANCE');
      expect(res.maintenanceRoomsCount).toBe(2);
      expect(res.items.length).toBe(2);
      expect(res.summary).toContain('P.205');
      expect(res.summary).toContain('P.308');
      expect(res.summary).toContain('đang ở trạng thái bảo trì kỹ thuật');
    });

    it('classifies provider complaints accurately for "Tôi có bao nhiêu báo cáo vi phạm"', async () => {
      const providerId = 'provider-my-viol-test';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const mockViolations = [
        {
          id: 'v-1',
          contract: { contractNumber: 'HD-2026-0005', customerId: 'cust-1' },
          customerName: 'Võ Thị Bích Thảo',
          description: 'Chậm thanh toán tiền thuê quá 15 ngày',
          violationRule: { name: 'Chậm thanh toán', targetType: 'CUSTOMER' },
          status: 'REPORTED',
        },
        {
          id: 'v-2',
          contract: { contractNumber: 'HD-2026-0008', customerId: 'cust-3' },
          customerName: 'Bùi Anh Tuấn',
          description: 'Bàn giao phòng và thiết bị hư hỏng không đúng cam kết',
          violationRule: { name: 'Bàn giao phòng/thiết bị', targetType: 'PROVIDER' },
          status: 'REPORTED',
        },
      ];

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'contracts.violations.search') {
          return Promise.resolve(mockViolations);
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'VIOLATIONS_DISPUTES', queryType: 'SEARCH', filters: { reportType: 'REPORTED_AGAINST_ME' } },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Tôi có bao nhiêu báo cáo vi phạm',
      );

      expect(res.count).toBe(1); // Only 1 complaint against provider (Bùi Anh Tuấn), customer violation excluded
      expect(res.providerComplaintsCount).toBe(1);
      expect(res.customerViolationsCount).toBe(0);
      expect(res.customerViolations).toBeUndefined();
      expect(res.summary).toContain('Bạn hiện đang có 1 khiếu nại/báo cáo từ khách hàng');
      expect(res.guidance?.answeringRules?.[0]).toContain("Người hỏi xưng 'Tôi' chính là Bạn (Provider)");
    });

    it('synthesizes SERVICES_CATALOG with active contracts to calculate userCount, popularity, and tie-breaking', async () => {
      const providerId = 'provider-services-popularity';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const mockServices = [
        {
          id: 'svc-1',
          name: 'Thuê phòng / Căn hộ tại Vinhomes Central Park',
          prices: [{ id: 'price-1', price: 16000000, unit: 'tháng' }],
          category: { name: 'Cho thuê Bất động sản' },
          status: 'ACTIVE',
        },
        {
          id: 'svc-2',
          name: 'Điện sinh hoạt - Vinhomes Central Park',
          prices: [{ id: 'price-2', price: 3500, unit: 'kWh' }],
          category: { name: 'Bảo trì & Sửa chữa' },
          status: 'ACTIVE',
        },
        {
          id: 'svc-3',
          name: 'Nước sinh hoạt - Vinhomes Central Park',
          prices: [{ id: 'price-3', price: 25000, unit: 'm3' }],
          category: { name: 'Bảo trì & Sửa chữa' },
          status: 'ACTIVE',
        },
      ];

      // 12 active contracts, each has all 3 services
      const mockContracts = Array.from({ length: 12 }, (_, i) => ({
        id: `c-${i + 1}`,
        contractNumber: `HD-2026-${String(i + 1).padStart(4, '0')}`,
        customerId: `cust-${i + 1}`,
        roomId: `room-${i + 1}`,
        status: 'ACTIVE',
        services: [
          { servicePriceId: 'price-1', serviceName: 'Thuê phòng / Căn hộ tại Vinhomes Central Park' },
          { servicePriceId: 'price-2', serviceName: 'Điện sinh hoạt - Vinhomes Central Park' },
          { servicePriceId: 'price-3', serviceName: 'Nước sinh hoạt - Vinhomes Central Park' },
        ],
      }));

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'services.find') {
          return Promise.resolve({ data: mockServices });
        }
        if (pattern.cmd === 'contracts.find') {
          return Promise.resolve(mockContracts);
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'SERVICES_CATALOG', queryType: 'STATISTICS' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Dịch vụ nào có nhiều người dùng nhất',
      );

      expect(res.domain).toBe('SERVICES_CATALOG');
      expect(res.count).toBe(3);
      expect(res.isTie).toBe(true);
      expect(res.highestUserCount).toBe(12);
      expect(res.items[0].userCount).toBe(12);
      expect(res.items[1].userCount).toBe(12);
      expect(res.items[2].userCount).toBe(12);
      expect(res.summary).toContain('đều có số lượng người dùng cao nhất và bằng nhau, với 12 khách hàng');
      expect(res.guidance?.answeringRules?.[0]).toContain('TUYỆT ĐỐI KHÔNG trả lời là');
      expect(res.guidance?.answeringRules?.[0]).toContain('ĐỀU CÓ CÙNG 12 KHÁCH HÀNG');
    });

    it('identifies the leading service when user counts differ in SERVICES_CATALOG', async () => {
      const providerId = 'provider-services-leading';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const mockServices = [
        {
          id: 'svc-1',
          name: 'Thuê phòng / Căn hộ',
          prices: [{ id: 'p-1', price: 10000000 }],
        },
        {
          id: 'svc-2',
          name: 'Giặt ủi cao cấp',
          prices: [{ id: 'p-2', price: 50000 }],
        },
      ];

      const mockContracts = [
        {
          id: 'c-1',
          customerId: 'cust-1',
          services: [{ servicePriceId: 'p-1' }, { servicePriceId: 'p-2' }],
        },
        {
          id: 'c-2',
          customerId: 'cust-2',
          services: [{ servicePriceId: 'p-1' }],
        },
      ];

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'services.find') {
          return Promise.resolve({ data: mockServices });
        }
        if (pattern.cmd === 'contracts.find') {
          return Promise.resolve(mockContracts);
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'SERVICES_CATALOG', queryType: 'STATISTICS' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Dịch vụ nào có nhiều người dùng nhất',
      );

      expect(res.isTie).toBe(false);
      expect(res.mostPopularService).toBe('Thuê phòng / Căn hộ');
      expect(res.items[0].userCount).toBe(2);
      expect(res.items[1].userCount).toBe(1);
      expect(res.summary).toContain("Dịch vụ có nhiều người dùng nhất hiện tại là 'Thuê phòng / Căn hộ' với 2 khách hàng");
    });

    it('aggregates customer debt and unpaid rooms in BILLING_INVOICES', async () => {
      const providerId = 'provider-billing-debtors';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const mockInvoices = [
        {
          id: 'inv-1',
          invoiceNumber: 'INV-001',
          customerId: 'cust-1',
          customerName: 'Nguyễn Văn A',
          roomNumber: '101',
          totalAmount: 15000000,
          status: 'UNPAID',
        },
        {
          id: 'inv-2',
          invoiceNumber: 'INV-002',
          customerId: 'cust-1',
          customerName: 'Nguyễn Văn A',
          roomNumber: '101',
          totalAmount: 5000000,
          status: 'UNPAID',
        },
        {
          id: 'inv-3',
          invoiceNumber: 'INV-003',
          customerId: 'cust-2',
          customerName: 'Trần Thị B',
          roomNumber: '202',
          totalAmount: 8000000,
          status: 'UNPAID',
        },
      ];

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'billing.invoices.find') {
          return Promise.resolve({ data: mockInvoices });
        }
        return Promise.resolve([]);
      });

      const res = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'BILLING_INVOICES', queryType: 'SEARCH' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Khách hàng nào nợ nhiều tiền nhất',
      );

      expect(res.domain).toBe('BILLING_INVOICES');
      expect(res.highestDebtCustomer).toBeDefined();
      expect(res.highestDebtCustomer.totalDebtVnd).toBe(20000000); // 15M + 5M
      expect(res.highestDebtCustomer.unpaidInvoicesCount).toBe(2);
      expect(res.unpaidRooms).toEqual(expect.arrayContaining(['101', '202']));
      expect(res.summary).toContain('Khách hàng nợ nhiều tiền nhất hiện tại là khách');
      expect(res.summary).toContain('20.000.000 đ');
    });

    it('supports autonomous multi-turn tool chaining (Turn 1: SERVICES_CATALOG -> Turn 2: CONTRACTS -> Turn 3: Synthesis)', async () => {
      const providerId = 'provider-chaining-test';

      mockProxy.send.mockImplementation((_client: any, pattern: any) => {
        if (pattern.cmd === 'services.find') {
          return Promise.resolve({
            data: [
              {
                id: 'svc-elec',
                name: 'Điện sinh hoạt',
                price: 3500,
                status: 'ACTIVE',
              },
            ],
          });
        }
        if (pattern.cmd === 'contracts.find') {
          return Promise.resolve([
            {
              id: 'ctr-1',
              contractNumber: 'HD-2026-0001',
              customerId: 'cust-1',
              status: 'ACTIVE',
              services: [{ serviceName: 'Điện sinh hoạt' }],
            },
            {
              id: 'ctr-2',
              contractNumber: 'HD-2026-0002',
              customerId: 'cust-2',
              status: 'ACTIVE',
              services: [{ serviceName: 'Điện sinh hoạt' }],
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const postSpy = jest
        .spyOn((service as any).httpClient, 'post')
        // Turn 1: Model asks for SERVICES_CATALOG
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'SERVICES_CATALOG',
                          queryType: 'SEARCH',
                          keyword: 'Điện',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        // Turn 2: Model chains and asks for CONTRACTS using the service keyword
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'query_provider_data',
                        args: {
                          domain: 'CONTRACTS',
                          queryType: 'SEARCH',
                          keyword: 'Điện sinh hoạt',
                          filters: { status: 'ACTIVE' },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        })
        // Turn 3: Model synthesizes final JSON answer
        .mockResolvedValueOnce({
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        answer: 'Dịch vụ Điện sinh hoạt hiện có 2 khách hàng đang sử dụng trên 2 hợp đồng đang có hiệu lực (gồm khách [[TENANT_CTR_1]] và khách [[TENANT_CTR_2]]).',
                        actionIntent: {
                          title: 'Xem hợp đồng dịch vụ',
                          targetRoute: '/provider/contracts',
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          },
        });

      const result = await service.performSemanticAiQuery(
        providerId,
        'Có bao nhiêu khách hàng đang dùng dịch vụ điện?',
        [],
      );

      expect(result.isAiTriggered).toBe(true);
      expect(postSpy).toHaveBeenCalledTimes(3); // Turn 1 (catalog) + Turn 2 (contracts) + Turn 3 (synthesis)
      expect(result.answer).toContain('2 khách hàng đang sử dụng trên 2 hợp đồng');
    });

    it('excludes RESERVED, MAINTENANCE, INACTIVE, and inactive-hierarchy rooms from vacant rooms in PROPERTIES_ROOMS', async () => {
      const providerId = 'provider-sync-rooms';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      const roomsFixture = [
        {
          id: 'r-vacant',
          roomNumber: '101',
          status: 'ACTIVE',
          floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'p-1', propertyName: 'Tòa A', status: 'ACTIVE' } } },
        },
        {
          id: 'r-occupied',
          roomNumber: '102',
          status: 'ACTIVE',
          floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'p-1', propertyName: 'Tòa A', status: 'ACTIVE' } } },
        },
        {
          id: 'r-reserved',
          roomNumber: '103',
          status: 'ACTIVE',
          floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'p-1', propertyName: 'Tòa A', status: 'ACTIVE' } } },
        },
        {
          id: 'r-maint',
          roomNumber: '104',
          status: 'MAINTENANCE',
          floor: { status: 'ACTIVE', block: { status: 'ACTIVE', property: { id: 'p-1', propertyName: 'Tòa A', status: 'ACTIVE' } } },
        },
        {
          id: 'r-inactive-block',
          roomNumber: '105',
          status: 'ACTIVE',
          floor: { status: 'ACTIVE', block: { status: 'INACTIVE', property: { id: 'p-1', propertyName: 'Tòa A', status: 'ACTIVE' } } },
        },
      ];

      mockProxy.send.mockImplementation((_client: any, pattern: any, data: any) => {
        if (pattern.cmd === 'catalog.rooms.findByProvider') return Promise.resolve(roomsFixture);
        if (pattern.cmd === 'catalog.rooms.searchForProvider') return Promise.resolve([roomsFixture[2]]);
        if (pattern.cmd === 'catalog.properties.findByProvider') {
          return Promise.resolve([{ id: 'p-1', propertyName: 'Tòa A', status: 'ACTIVE', blocks: [] }]);
        }
        if (pattern.cmd === 'contracts.findActiveByRoomIds') {
          expect(data.includePending).toBe(true);
          return Promise.resolve([
            { id: 'c-act', roomId: 'r-occupied', status: 'ACTIVE', customerName: 'Nguyễn Văn A' },
            { id: 'c-res', roomId: 'r-reserved', status: 'PENDING_PAYMENT', customerName: 'Trần Thị B' },
          ]);
        }
        return Promise.resolve([]);
      });

      const statsRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'PROPERTIES_ROOMS', queryType: 'STATISTICS', keyword: '' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Hiện còn bao nhiêu phòng trống?',
      );

      expect(statsRes.totalRooms).toBe(5);
      expect(statsRes.occupiedRooms).toBe(1);
      expect(statsRes.reservedRooms).toBe(1);
      expect(statsRes.vacantRooms).toBe(1);
      expect(statsRes.vacantRoomNumbers).toEqual(['101']);
      expect(statsRes.reservedRoomNumbers).toEqual(['103']);

      const detailRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'PROPERTIES_ROOMS', queryType: 'SEARCH', keyword: '103' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Phòng 103 có trống không?',
      );

      expect(detailRes.rentalStatus).toBe('RESERVED');
      expect(detailRes.summary).toContain('đang giữ chỗ');
      expect(detailRes.summary).toContain('KHÔNG phải phòng trống');
    });

    it('respects BOTH-rule direction via isCustomerViolation and reportedBy/actorId in VIOLATIONS_DISPUTES', async () => {
      const providerId = 'provider-both-rule';
      const vault: EntityVault = {
        tokenToName: new Map(),
        tokenToRoute: new Map(),
      };

      mockProxy.send.mockImplementation((_client: any, pattern: any, data: any) => {
        if (pattern.cmd === 'contracts.violations.search') {
          expect(data.actorId).toBe('provider-user-1');
          return Promise.resolve([
            {
              id: 'v-cust-by-me',
              reportedBy: 'provider-user-1',
              contract: { contractNumber: 'HD-1', customerId: 'cust-1' },
              violationRule: { name: 'Thỏa thuận chung', targetType: 'BOTH' },
              isAutoGenerated: false,
              status: 'REPORTED',
            },
            {
              id: 'v-against-me',
              reportedBy: 'cust-2',
              contract: { contractNumber: 'HD-2', customerId: 'cust-2' },
              violationRule: { name: 'Thỏa thuận chung', targetType: 'BOTH' },
              isAutoGenerated: false,
              status: 'REPORTED',
            },
          ]);
        }
        if (pattern.cmd === 'provider.violations.count') {
          if (data.type === 'REPORTED_BY_ME') return Promise.resolve(1);
          if (data.type === 'REPORTED_AGAINST_ME') return Promise.resolve(1);
          return Promise.resolve(2);
        }
        return Promise.resolve([]);
      });

      const byMeRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'VIOLATIONS_DISPUTES', queryType: 'SEARCH', keyword: '' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Khách hàng nào đang có vi phạm?',
        'provider-user-1',
      );
      expect(byMeRes.customerViolationsCount).toBe(1);
      expect(byMeRes.items[0].contractNumber).toBe('HD-1');

      const againstMeRes = await (service as any).executeFunctionCall(
        'query_provider_data',
        { domain: 'VIOLATIONS_DISPUTES', queryType: 'STATISTICS', keyword: '' },
        providerId,
        vault,
        'PROPERTY_MANAGER',
        'Tôi đang bị bao nhiêu báo cáo?',
        'provider-user-1',
      );
      expect(againstMeRes.providerComplaintsCount).toBe(1);
      expect(againstMeRes.items[0].contractNumber).toBe('HD-2');
    });
  });
});
