import * as path from 'path';
import * as dotenv from 'dotenv';
import axios, { AxiosInstance } from 'axios';
import {
  extractGeminiCandidateText,
  parseGeminiJsonOutput,
} from '@app/common';
import { DEFAULT_DELAY_MS, DEFAULT_TEMPERATURE } from '../config';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export interface EvalGenerateOptions {
  model?: string;
  failoverModel?: string;
  systemInstruction: string;
  contents: Array<{
    role: 'user' | 'model';
    parts: Array<Record<string, unknown>>;
  }>;
  tools?: unknown[];
  toolConfig?: Record<string, unknown>;
  generationConfig?: Record<string, unknown>;
  timeoutMs?: number;
  primaryTimeoutMs?: number;
  failoverTimeoutMs?: number;
  maxRetries?: number;
}

export interface EvalGenerateResponse {
  data: any;
  rawText: string;
  parsedJson: unknown;
  model: string;
  tier: 1 | 2;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  finishReason?: string;
}

export class EvalGeminiClient {
  readonly apiKey: string;
  readonly primaryModel: string;
  readonly failoverModel: string;
  readonly judgeModel: string;
  readonly baseUrl: string;
  private readonly httpClient: AxiosInstance;
  private readonly delayMs: number;
  private lastRequestCompletedAt = 0;

  constructor(options?: { delayMs?: number }) {
    const cleanEnv = (v?: string | null) =>
      (v || '').trim().replace(/^["']|["']$/g, '').trim();

    this.apiKey = cleanEnv(process.env.GEMINI_API_KEY);
    this.primaryModel =
      cleanEnv(process.env.GEMINI_PRIMARY_MODEL) || 'gemini-flash-lite-latest';
    this.failoverModel =
      cleanEnv(process.env.GEMINI_FAILOVER_MODEL) || 'gemini-3.1-flash-lite';
    this.judgeModel =
      cleanEnv(process.env.GEMINI_EVAL_JUDGE_MODEL) || this.failoverModel;
    this.baseUrl =
      cleanEnv(process.env.GEMINI_BASE_URL) ||
      'https://generativelanguage.googleapis.com/v1beta/models';
    this.delayMs = options?.delayMs ?? DEFAULT_DELAY_MS;
    this.httpClient = axios.create({ timeout: 25000 });
  }

  hasApiKey(): boolean {
    return this.apiKey.length > 0;
  }

  private async waitForPacing(): Promise<void> {
    if (this.delayMs <= 0 || this.lastRequestCompletedAt === 0) return;
    const elapsed = Date.now() - this.lastRequestCompletedAt;
    if (elapsed < this.delayMs) {
      await new Promise((r) => setTimeout(r, this.delayMs - elapsed));
    }
  }

  async generateWithFailover(
    options: EvalGenerateOptions,
  ): Promise<EvalGenerateResponse> {
    if (!this.hasApiKey()) {
      throw new Error(
        'GEMINI_API_KEY is missing. Set GEMINI_API_KEY in ServiceHubBackend/.env or run with --dry-run.',
      );
    }

    const primary = options.model || this.primaryModel;
    const failover = options.failoverModel || this.failoverModel;

    try {
      return await this.callModelWithRetries(primary, 1, {
        ...options,
        timeoutMs: options.primaryTimeoutMs ?? options.timeoutMs,
      });
    } catch (primaryErr: any) {
      console.warn(
        `[EvalGeminiClient] Primary model failed (${primaryErr?.message || primaryErr}). Failing over to ${failover}...`,
      );
      if (failover && failover !== primary) {
        return await this.callModelWithRetries(failover, 2, {
          ...options,
          timeoutMs: options.failoverTimeoutMs ?? options.timeoutMs,
        });
      }
      throw primaryErr;
    }
  }

  async callSingleModel(
    model: string,
    options: EvalGenerateOptions,
  ): Promise<EvalGenerateResponse> {
    if (!this.hasApiKey()) {
      throw new Error(
        'GEMINI_API_KEY is missing. Set GEMINI_API_KEY in ServiceHubBackend/.env or run with --dry-run.',
      );
    }
    return this.callModelWithRetries(model, 1, options);
  }

  private async callModelWithRetries(
    model: string,
    tier: 1 | 2,
    options: EvalGenerateOptions,
  ): Promise<EvalGenerateResponse> {
    const maxRetries = options.maxRetries ?? 2;
    let lastError: any = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.waitForPacing();
      const start = Date.now();
      try {
        const url = `${this.baseUrl}/${model}:generateContent`;
        const body: Record<string, unknown> = {
          systemInstruction: {
            parts: [{ text: options.systemInstruction }],
          },
          contents: options.contents,
          generationConfig: {
            temperature: DEFAULT_TEMPERATURE,
            ...(options.generationConfig || {}),
          },
        };
        if (options.tools) body.tools = options.tools;
        if (options.toolConfig) body.toolConfig = options.toolConfig;

        const resp = await this.httpClient.post(url, body, {
          timeout: options.timeoutMs ?? 20000,
          headers: { 'x-goog-api-key': this.apiKey },
        });
        this.lastRequestCompletedAt = Date.now();
        const latencyMs = this.lastRequestCompletedAt - start;
        const data = resp.data;
        const rawText = extractGeminiCandidateText(data);
        const parsedJson = parseGeminiJsonOutput(rawText);
        const usage = data?.usageMetadata || {};

        const finishReason = data?.candidates?.[0]?.finishReason;

        return {
          data,
          rawText,
          parsedJson,
          model,
          tier,
          latencyMs,
          inputTokens: Number(usage.promptTokenCount || 0),
          outputTokens: Number(usage.candidatesTokenCount || 0),
          thoughtsTokens: Number(usage.thoughtsTokenCount || 0),
          ...(finishReason ? { finishReason } : {}),
        };
      } catch (err: any) {
        this.lastRequestCompletedAt = Date.now();
        const status = err?.response?.status;
        const apiMessage =
          err?.response?.data?.error?.message ||
          (err?.response?.data ? JSON.stringify(err.response.data) : undefined) ||
          err?.message ||
          String(err);
        const detailedError = new Error(
          `Gemini API error (model=${model}, status=${status ?? 'unknown'}): ${apiMessage}`,
        );
        lastError = detailedError;
        const retryable = status === 429 || status === 503;
        if (!retryable || attempt === maxRetries) {
          throw detailedError;
        }
        const backoff = Math.min(20000, 2000 * Math.pow(2, attempt) + 500);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw lastError;
  }
}
