import {
  buildVietnameseOrTsQuery,
  ContractRagService,
  extractCrossReferences,
  splitMarkdownContractSections,
  subChunkClause,
} from './contract-rag.service';

describe('ContractRagService & Vietnamese tsvector search', () => {
  let service: ContractRagService;
  let mockPrisma: any;
  let mockGeminiClient: any;
  let mockRedisClient: any;

  beforeEach(() => {
    mockPrisma = {
      contract: {
        findUnique: jest.fn(),
      },
      contractTemplate: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      documentVector: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $queryRaw: jest.fn(),
    };

    mockGeminiClient = {
      isConfigured: jest.fn().mockReturnValue(true),
      generateWithFailover: jest.fn(),
    };

    mockRedisClient = {
      status: 'ready',
      get: jest.fn().mockResolvedValue(null),
      setex: jest.fn().mockResolvedValue('OK'),
      zremrangebyscore: jest.fn().mockResolvedValue(0),
      zcard: jest.fn().mockResolvedValue(0),
      zadd: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
    };

    const mockRedisService: any = {
      getClient: () => mockRedisClient,
    };

    service = new ContractRagService(
      mockPrisma,
      mockGeminiClient,
      mockRedisService,
    );
  });

  it('strips Vietnamese stopwords and builds OR (|) tsquery with đ -> d normalization', () => {
    const { keywords, tsQuery } = buildVietnameseOrTsQuery(
      'Khách thuê có được tự ý sơn lại phòng không?',
    );
    expect(keywords).toContain('son');
    expect(keywords).toContain('phong');
    expect(keywords).not.toContain('khach');
    expect(keywords).not.toContain('duoc');
    expect(keywords).not.toContain('khong');
    expect(tsQuery).toContain(' | ');
  });

  it('extracts cross-references like Điều 5 and Phụ lục A', () => {
    const refs = extractCrossReferences(
      'Xem thêm quy định bồi thường tại Điều 5 và Phụ lục A đính kèm.',
    );
    expect(refs).toEqual(expect.arrayContaining(['dieu 5', 'phu luc a']));
  });

  it('expands cross-referenced clauses and falls back to TOC when 0 SQL hits match on long contracts', async () => {
    const longFiller = 'Nội dung chi tiết hợp đồng thuê căn hộ dịch vụ tiêu chuẩn. '.repeat(450);
    mockPrisma.contract.findUnique.mockResolvedValue({
      id: 'contract-1',
      contractNumber: 'HD-01',
      providerId: 'prov-1',
      customerId: 'cust-1',
      revision: 2,
      depositAmount: 10000000,
      termsParameters: {},
      revisions: [
        {
          revisionNumber: 2,
          termsSnapshot: {
            sections: [
              {
                heading: 'Điều 7. Bảo quản phòng',
                body: `Bên B không được tự ý thay đổi màu sơn phòng. Xem thêm Điều 9. ${longFiller}`,
              },
              {
                heading: 'Điều 9. Phạt vi phạm bảo quản',
                body: 'Mức bồi thường chi phí sơn sửa lại theo hóa đơn thực tế.',
              },
            ],
          },
        },
      ],
      terms: [],
    });

    // Simulate SQL hit returning Điều 7 only -> cross-ref should pull Điều 9
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        chunk_key: 'Điều 7. Bảo quản phòng',
        normalized_key: 'dieu 7. bao quan phong',
        content_chunk: `Bên B không được tự ý thay đổi màu sơn phòng. Xem thêm Điều 9. ${longFiller}`,
        normalized_chunk: 'ben b khong duoc tu y thay doi mau son phong',
        rank: 0.9,
      },
    ]);

    const retrieval = await service.retrieveClauses({
      contractId: 'contract-1',
      query: 'Khách thuê có được tự ý sơn lại phòng không?',
      role: 'CUSTOMER',
      scopeActorId: 'cust-1',
    });

    expect(retrieval.isFullContract).toBe(false);
    expect(retrieval.chunks.some((c) => c.chunkKey.includes('Điều 7'))).toBe(true);
    expect(retrieval.chunks.some((c) => c.chunkKey.includes('Điều 9'))).toBe(true);
    expect(retrieval.toc).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Điều 7. Bảo quản phòng'),
        'Điều 9. Phạt vi phạm bảo quản',
      ]),
    );

    // 0 hits fallback
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    const fallbackRetrieval = await service.retrieveClauses({
      contractId: 'contract-1',
      query: 'từ khóa không tồn tại xyz',
      role: 'CUSTOMER',
      scopeActorId: 'cust-1',
    });
    expect(fallbackRetrieval.chunks.length).toBeGreaterThan(0);
    expect(fallbackRetrieval.toc.length).toBeGreaterThan(0);
  });

  it('rejects cross-tenant caller with 403 and NEVER caches Tier 3 degraded response in Redis', async () => {
    mockPrisma.contract.findUnique.mockResolvedValue({
      id: 'contract-1',
      contractNumber: 'HD-01',
      providerId: 'prov-A',
      customerId: 'cust-A',
      revision: 1,
      depositAmount: 5000000,
      termsParameters: {},
      revisions: [
        {
          revisionNumber: 1,
          termsSnapshot: {
            sections: [
              {
                heading: 'Điều 7',
                body: 'Bên B không được tự ý thay đổi màu sơn phòng khi chưa có văn bản đồng ý.',
              },
            ],
          },
        },
      ],
      terms: [],
    });

    // Cross-tenant Provider B -> 403
    await expect(
      service.askContractQuestion({
        contractId: 'contract-1',
        question: 'Khách thuê có được sơn lại phòng không?',
        actorUserId: 'user-B',
        actorRole: 'PROVIDER',
        resolvedProviderId: 'prov-B',
      }),
    ).rejects.toMatchObject({ error: { statusCode: 403 } });

    // Tier 1 & Tier 2 down -> Tier 3 degraded response, must NOT call setex
    mockGeminiClient.generateWithFailover.mockResolvedValueOnce(null);
    const degradedRes = await service.askContractQuestion({
      contractId: 'contract-1',
      question: 'Khách thuê có được sơn lại phòng không?',
      actorUserId: 'user-A',
      actorRole: 'PROVIDER',
      resolvedProviderId: 'prov-A',
    });

    expect(degradedRes.degraded).toBe(true);
    expect(degradedRes.fallbackClauses.length).toBeGreaterThan(0);
    expect(mockRedisClient.setex).not.toHaveBeenCalled();
  });

  it('rejects hallucinated citations via Groundedness check and falls back to Tier 3', async () => {
    mockPrisma.contract.findUnique.mockResolvedValue({
      id: 'contract-1',
      contractNumber: 'HD-01',
      providerId: 'prov-A',
      customerId: 'cust-A',
      revision: 1,
      depositAmount: 5000000,
      termsParameters: {},
      revisions: [
        {
          revisionNumber: 1,
          termsSnapshot: {
            sections: [
              {
                heading: 'Điều 7',
                body: 'Bên B không được tự ý thay đổi màu sơn phòng.',
              },
            ],
          },
        },
      ],
      terms: [],
    });

    // LLM invents Điều 99 with fabricated snippet
    mockGeminiClient.generateWithFailover.mockResolvedValueOnce({
      data: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    answer: 'Theo Điều 99, bên thuê bị phạt 50 triệu đồng.',
                    citations: [
                      {
                        clauseNumber: 'Điều 99',
                        snippet: 'Phạt ngay 50 triệu đồng nếu tự ý sơn tường màu xanh.',
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      },
      model: 'gemini-flash-lite-latest',
      latencyMs: 200,
      tier: 1,
    });

    const res = await service.askContractQuestion({
      contractId: 'contract-1',
      question: 'Có được sơn lại phòng không?',
      actorUserId: 'cust-A',
      actorRole: 'CUSTOMER',
    });

    expect(res.degraded).toBe(true);
    expect(res.degradedReason).toBe('UNGROUNDED_CITATION');
    expect(mockRedisClient.setex).not.toHaveBeenCalled();
  });

  it('splits multi-heading markdown sections and sub-chunks long clauses with overlap', () => {
    const markdown = [
      'Phần mở đầu hợp đồng.',
      '### Điều 1: Đối tượng hợp đồng',
      'Nội dung đối tượng thuê phòng và tài sản bàn giao.',
      '### Điều 2: Thời hạn và gia hạn',
      'Thời hạn thuê 12 tháng, có thể gia hạn.',
      'Phụ lục A: Danh mục thiết bị',
      'Máy lạnh, tủ lạnh, bàn ghế.',
    ].join('\n');

    const split = splitMarkdownContractSections('Nội dung chung', markdown);
    expect(split.length).toBeGreaterThanOrEqual(4);
    expect(split.some((s) => s.heading.startsWith('Điều 1'))).toBe(true);
    expect(split.some((s) => s.heading.startsWith('Phụ lục A'))).toBe(true);

    const longBody = Array.from({ length: 12 }, (_, idx) => {
      const k = idx + 1;
      return `Khoản ${k}. Bên thuê có trách nhiệm bảo quản trang thiết bị phòng ở số ${k} và thanh toán đầy đủ các chi phí phát sinh theo đúng quy định của hợp đồng đã ký kết giữa hai bên.`;
    }).join('\n');

    const subChunks = subChunkClause('Điều 7: Quyền và nghĩa vụ', longBody, 600, 120);
    expect(subChunks.length).toBeGreaterThan(1);
    expect(subChunks[0].chunkKey).toContain('(Phần 1/');
    expect(subChunks[1].chunkKey).toContain('(Phần 2/');
    expect(subChunks.every((c) => c.contentChunk.length <= 750)).toBe(true);
  });

  it('merges ContractTemplate sections + {{placeholders}} + ContractTerm + dynamic termsParameters when snapshot has no sections', async () => {
    mockPrisma.contract.findUnique.mockResolvedValue({
      id: 'contract-merge-1',
      contractNumber: 'HD-2026-009',
      providerId: 'prov-1',
      customerId: 'cust-1',
      templateId: 'tpl-1',
      depositAmount: 5000000,
      startDate: new Date('2026-01-01'),
      endDate: new Date('2027-01-01'),
      termsParameters: {
        monthlyPrice: 4500000,
        customCleaningFee: 200000,
        petAllowed: false,
      },
      revisions: [
        {
          revisionNumber: 2,
          termsSnapshot: {
            depositAmount: 5000000,
            termsParameters: {
              monthlyPrice: 4500000,
              customCleaningFee: 200000,
              petAllowed: false,
            },
            terms: [{ title: 'Snapshot Note', content: 'Thanh toán qua chuyển khoản trước ngày 05.' }],
          },
        },
      ],
      terms: [
        {
          termId: 'term-pet',
          isRequired: true,
          orderIndex: 1,
          term: {
            content:
              'Điều 9: Nội quy thú cưng: Không nuôi thú cưng tại căn hộ nếu chưa được sự đồng ý bằng văn bản của Bên A.',
          },
        },
      ],
    });

    mockPrisma.contractTemplate.findUnique.mockResolvedValue({
      id: 'tpl-1',
      content: {
        sections: [
          {
            title: 'Điều 2: Tiền cọc & Thanh toán',
            content: 'Tiền đặt cọc là {{deposit_amount}} VNĐ, giá thuê {{monthly_amount}} VNĐ/tháng.',
          },
        ],
      },
    });

    const result = await service.extractContractChunks('contract-merge-1');

    expect(result.chunks.some((c) => c.contentChunk.includes('5.000.000') || c.contentChunk.includes('5,000,000'))).toBe(true);
    expect(
      result.chunks.some(
        (c) => c.chunkKey.includes('Điều 9') && c.contentChunk.includes('thú cưng'),
      ),
    ).toBe(true);
    expect(result.chunks.some((c) => c.contentChunk.includes('customCleaningFee: 200000'))).toBe(true);
  });

  it('expands legal synonyms in buildVietnameseOrTsQuery', () => {
    const query = buildVietnameseOrTsQuery('Có được nuôi thú cưng không?');
    expect(query.keywords).toContain('thu');
    expect(query.keywords).toContain('cung');
    expect(query.keywords).toContain('vat');
    expect(query.keywords).toContain('nuoi');
    expect(query.tsQuery).toContain('vat');
  });
});
