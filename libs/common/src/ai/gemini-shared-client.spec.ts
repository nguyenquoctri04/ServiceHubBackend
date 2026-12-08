import {
  extractGeminiCandidateText,
  GeminiSharedClientService,
  parseGeminiJsonOutput,
} from './gemini-shared-client.service';

describe('GeminiSharedClientService & response extractors', () => {
  it('extractGeminiCandidateText skips thought parts and prefers non-thought JSON/text', () => {
    const candidate = {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: 'Internal reasoning {"bad": 1}' },
              { text: '```json\n{"answer": "ok"}\n```' },
            ],
          },
        },
      ],
    };

    expect(extractGeminiCandidateText(candidate)).toBe(
      '```json\n{"answer": "ok"}\n```',
    );
  });

  it('parseGeminiJsonOutput extracts JSON from fenced blocks and prose wrappers', () => {
    expect(
      parseGeminiJsonOutput('Đây là kết quả:\n```json\n{"a": 1, "b": "x"}\n```\nHết.'),
    ).toEqual({ a: 1, b: 'x' });

    expect(
      parseGeminiJsonOutput('Tóm tắt phân tích: {"dossierStatus":"READY"} (xong)'),
    ).toEqual({ dossierStatus: 'READY' });

    expect(parseGeminiJsonOutput('not json at all')).toBeNull();
  });

  it('does not trip circuit breaker when primary & failover fail solely with HTTP 400 prompt errors', async () => {
    const service = new GeminiSharedClientService({
      get: (key: string) => (key === 'GEMINI_API_KEY' ? 'test-key' : undefined),
    } as any);
    jest.spyOn(service, 'acquireRateLimitSlot').mockResolvedValue(true);
    jest.spyOn(service, 'releaseRateLimitSlot').mockResolvedValue(undefined);
    jest.spyOn(service, 'recordAdditionalRpmCall').mockResolvedValue(undefined);
    const badReqErr: any = new Error('Bad Request');
    badReqErr.response = { status: 400 };
    jest.spyOn(service, 'callRawModel').mockRejectedValue(badReqErr);

    for (let i = 0; i < 4; i++) {
      const res = await service.generateWithFailover({
        priority: 'ADMIN',
        contents: [{ role: 'user', parts: [{ text: 'bad payload' }] }],
      });
      expect(res).toBeNull();
    }

    expect((service as any).consecutiveFailures).toBe(0);
    expect((service as any).circuitState).toBe('CLOSED');
    await service.onModuleDestroy();
  });
});
