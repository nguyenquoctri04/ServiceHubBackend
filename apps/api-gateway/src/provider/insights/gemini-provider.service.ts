import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import Redis from 'ioredis';
import {
  ProviderInsight,
  ProviderInsightSchema,
  ProviderInsightSnapshot,
} from './dto/provider-insight.dto';

export interface ModelCallResult {
  insight: ProviderInsight;
  model: string;
  latencyMs: number;
}

const GLOBAL_ACQUIRE_LUA_SCRIPT = `
local semKey = KEYS[1]
local bucketKey = KEYS[2]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxConcurrent = tonumber(ARGV[3])
local maxRpm = tonumber(ARGV[4])
local semTtlSec = tonumber(ARGV[5])
local member = ARGV[6]

local currentSlots = tonumber(redis.call('GET', semKey) or '0')
if currentSlots >= maxConcurrent then
  return 0
end

redis.call('ZREMRANGEBYSCORE', bucketKey, 0, now - windowMs)
local count = redis.call('ZCARD', bucketKey)
if count >= maxRpm then
  return 0
end

local nextSlots = redis.call('INCR', semKey)
redis.call('EXPIRE', semKey, semTtlSec)
redis.call('ZADD', bucketKey, now, member)
redis.call('EXPIRE', bucketKey, 120)
return 1
`;

@Injectable()
export class GeminiProviderService implements OnModuleDestroy {
  private readonly logger = new Logger(GeminiProviderService.name);
  private readonly apiKey: string;
  private readonly primaryModel: string;
  private readonly failoverModel: string;
  private readonly baseUrl: string;
  private readonly httpClient: AxiosInstance;
  private redisClient: Redis | null = null;

  // In-memory fallback concurrency & rate limiting
  private inMemoryActiveCalls = 0;
  private inMemoryTokenTimestamps: number[] = [];

  // Circuit breaker state
  private circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private consecutiveFailures = 0;
  private lastFailureTime = 0;
  private readonly circuitResetTimeoutMs = 60000; // 60s
  private readonly maxConsecutiveFailures = 3;
  private isDestroyed = false;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('GEMINI_API_KEY') || process.env.GEMINI_API_KEY || '';
    this.primaryModel =
      this.configService.get<string>('GEMINI_PRIMARY_MODEL') || 'gemini-flash-lite-latest';
    this.failoverModel =
      this.configService.get<string>('GEMINI_FAILOVER_MODEL') || 'gemini-3.1-flash-lite';
    this.baseUrl =
      this.configService.get<string>('GEMINI_API_URL') ||
      'https://generativelanguage.googleapis.com/v1beta/models';

    this.httpClient = axios.create({
      timeout: 8000, // 8s timeout
    });

    const redisUrl =
      this.configService.get<string>('REDIS_CACHE_URL') ||
      process.env.REDIS_CACHE_URL ||
      'redis://localhost:6379';

    try {
      this.redisClient = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (this.isDestroyed ? null : Math.min(times * 2000, 30000)),
      });
      this.redisClient.on('error', () => {
        // Prevent unhandled error event; retryStrategy handles reconnects automatically
      });
      this.redisClient.connect().catch(() => {
        this.logger.warn(
          'Redis initial connect failed; using in-memory semaphore & rate limiter fallback until Redis recovers.',
        );
      });
    } catch {
      this.redisClient = null;
    }
  }

  /**
   * Acquire semaphore slot (max 2 concurrent requests) and token bucket slot (max 10 RPM)
   */
  async acquireRateLimitSlot(): Promise<boolean> {
    const now = Date.now();

    // Check circuit breaker
    if (this.circuitState === 'OPEN') {
      if (now - this.lastFailureTime > this.circuitResetTimeoutMs) {
        this.circuitState = 'HALF_OPEN';
        this.logger.log('Circuit breaker entered HALF_OPEN state.');
      } else {
        this.logger.warn('Circuit breaker is OPEN. Skipping LLM call.');
        return false;
      }
    }

    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const semaphoreKey = 'sh:ai:semaphore:slots';
        const bucketKey = 'sh:ai:ratelimit:bucket';
        const allowed = await this.redisClient.eval(
          GLOBAL_ACQUIRE_LUA_SCRIPT,
          2,
          semaphoreKey,
          bucketKey,
          String(now),
          '60000',
          '2',
          '10',
          '30',
          `${now}-${Math.random()}`,
        );
        return Number(allowed) === 1;
      } catch (err: any) {
        this.logger.warn(`Redis rate limit check failed, falling back to in-memory: ${err?.message || err}`);
      }
    }

    // In-memory fallback
    if (this.inMemoryActiveCalls >= 2) {
      return false;
    }

    const minuteAgo = now - 60000;
    this.inMemoryTokenTimestamps = this.inMemoryTokenTimestamps.filter((t) => t > minuteAgo);
    if (this.inMemoryTokenTimestamps.length >= 10) {
      return false;
    }

    this.inMemoryActiveCalls++;
    this.inMemoryTokenTimestamps.push(now);
    return true;
  }

  async releaseRateLimitSlot(): Promise<void> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const semaphoreKey = 'sh:ai:semaphore:slots';
        const val = await this.redisClient.decr(semaphoreKey);
        if (val < 0) {
          await this.redisClient.set(semaphoreKey, 0);
        }
        return;
      } catch (err: any) {
        this.logger.warn(`Redis release slot failed: ${err?.message || err}`);
      }
    }
    if (this.inMemoryActiveCalls > 0) {
      this.inMemoryActiveCalls--;
    }
  }

  /**
   * Record an additional outgoing HTTP request to Gemini (e.g. multi-turn tool calling)
   * into the rate limit token bucket so Google's RPM limit is accurately mirrored.
   */
  async recordAdditionalRpmCall(): Promise<void> {
    const now = Date.now();
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const bucketKey = 'sh:ai:ratelimit:bucket';
        await this.redisClient.zadd(bucketKey, now, `${now}-${Math.random()}`);
        await this.redisClient.expire(bucketKey, 120);
      } catch (err: any) {
        this.logger.warn(`Redis record additional RPM call failed: ${err.message}`);
      }
    } else {
      this.inMemoryTokenTimestamps.push(now);
    }
  }

  /**
   * Gọi mô hình Gemini với chiến lược Dự phòng 3 Tầng & Native Structured Output
   */
  async generateInsight(
    snapshot: ProviderInsightSnapshot,
  ): Promise<ModelCallResult | null> {
    if (!this.apiKey) {
      this.logger.warn('GEMINI_API_KEY is not configured. Fallback to Tier 3.');
      return null;
    }

    const hasSlot = await this.acquireRateLimitSlot();
    if (!hasSlot) {
      this.logger.warn('Rate limit / Concurrency cap reached. Fallback to Tier 3.');
      return null;
    }

    const startTime = Date.now();
    try {
      this.logger.debug(
        `[GEMINI_DISPATCH] Provider: ${snapshot.providerId} (${snapshot.providerType}), Primary: ${this.primaryModel}, Failover: ${this.failoverModel}`,
      );
      // 1. Thử Tầng 1: Primary Model (gemini-flash-lite-latest) có Decorrelated Jitter Retry
      let primaryResult: ProviderInsight | null = null;
      try {
        primaryResult = await this.callGeminiWithRetry(this.primaryModel, snapshot);
      } catch (err: any) {
        this.logger.warn(
          `Primary model call failed after retries: ${err.message}. Proceeding to failover.`,
        );
      }

      if (primaryResult) {
        this.recordSuccess();
        const latencyMs = Date.now() - startTime;
        this.logger.debug(
          `[GEMINI_TIER1_PRIMARY_SUCCESS] Model: ${this.primaryModel}, Latency: ${latencyMs}ms, Drivers: ${primaryResult.revenueDrivers.length}, Actions: ${primaryResult.actionIntents.length}`,
        );
        return {
          insight: primaryResult,
          model: this.primaryModel,
          latencyMs,
        };
      }

      // 2. Thử Tầng 2: Failover Model (gemini-3.1-flash-lite)
      this.logger.warn(`Primary model failed. Attempting failover to ${this.failoverModel}...`);
      let failoverResult: ProviderInsight | null = null;
      try {
        failoverResult = await this.callGeminiWithRetry(this.failoverModel, snapshot);
      } catch (err: any) {
        this.logger.warn(`Failover model call failed after retries: ${err.message}.`);
      }

      if (failoverResult) {
        this.recordSuccess();
        const latencyMs = Date.now() - startTime;
        this.logger.debug(
          `[GEMINI_TIER2_FAILOVER_SUCCESS] Model: ${this.failoverModel}, Latency: ${latencyMs}ms, Drivers: ${failoverResult.revenueDrivers.length}, Actions: ${failoverResult.actionIntents.length}`,
        );
        return {
          insight: failoverResult,
          model: this.failoverModel,
          latencyMs,
        };
      }

      this.recordFailure();
      return null;
    } catch (error: any) {
      this.logger.error(`Error during Gemini insight generation: ${error?.message || error}`);
      this.recordFailure();
      return null;
    } finally {
      await this.releaseRateLimitSlot();
    }
  }

  /**
   * Gọi mô hình với cơ chế retry bằng Decorrelated Jitter cho lỗi 429 và 503
   */
  private async callGeminiWithRetry(
    modelName: string,
    snapshot: ProviderInsightSnapshot,
  ): Promise<ProviderInsight | null> {
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await this.callGeminiModel(modelName, snapshot);
        if (result) return result;
        return null;
      } catch (err: any) {
        const status = err?.response?.status;
        const isRetryable = status === 429 || status === 503;
        if (!isRetryable || attempt === maxRetries) {
          throw err;
        }
        const baseBackoff = process.env.NODE_ENV === 'test' ? 1 : 1500;
        const waitMs = Math.min(
          20000,
          baseBackoff * Math.pow(2, attempt) + (process.env.NODE_ENV === 'test' ? 0 : Math.random() * 1000),
        );
        this.logger.warn(
          `Model ${modelName} returned HTTP ${status}. Retrying in ${Math.round(waitMs)}ms (attempt ${attempt + 1}/${maxRetries})...`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
    return null;
  }

  /**
   * Thực thi HTTP POST đến Google AI Studio REST API
   */
  private async callGeminiModel(
    modelName: string,
    snapshot: ProviderInsightSnapshot,
  ): Promise<ProviderInsight | null> {
    const url = `${this.baseUrl}/${modelName}:generateContent`;
    const systemInstructionText = this.buildSystemInstruction();
    const prompt = this.buildUserPrompt(snapshot);

    const requestBody = {
      systemInstruction: {
        parts: [{ text: systemInstructionText }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        temperature: 0.45,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            summary: { type: 'STRING' },
            revenueDrivers: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  claim: { type: 'STRING' },
                  impactAmount: { type: 'NUMBER' },
                  direction: {
                    type: 'STRING',
                    enum: ['POSITIVE', 'NEGATIVE', 'NEUTRAL'],
                  },
                  sourceRef: { type: 'STRING' },
                  confidence: { type: 'NUMBER' },
                },
                required: ['claim', 'impactAmount', 'direction', 'sourceRef'],
              },
            },
            actionIntents: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  id: { type: 'STRING' },
                  priority: {
                    type: 'STRING',
                    enum: ['HIGH', 'MEDIUM', 'LOW'],
                  },
                  title: { type: 'STRING' },
                  description: { type: 'STRING' },
                  intentType: {
                    type: 'STRING',
                    enum: [
                      'PREFILL_CONTRACT_AMENDMENT',
                      'PREFILL_PAYMENT_REMINDER',
                      'VIEW_CONTRACT_DETAIL',
                      'VIEW_INVOICE_DETAIL',
                    ],
                  },
                  targetRoute: { type: 'STRING' },
                  prefilledPayload: { type: 'OBJECT' },
                  requiresConfirmation: { type: 'BOOLEAN' },
                },
                required: ['id', 'title', 'description', 'intentType', 'targetRoute'],
              },
            },
          },
          required: ['summary', 'revenueDrivers', 'actionIntents'],
        },
      },
    };

    const callStart = Date.now();
    try {
      this.logger.debug(
        `[GEMINI_API_POST] Model: ${modelName}, PromptChars: ${prompt.length}, Temperature: 0.45`,
      );
      const response = await this.httpClient.post(url, requestBody, {
        headers: {
          'x-goog-api-key': this.apiKey,
        },
      });
      const candidates = response.data?.candidates;
      if (!candidates || candidates.length === 0) {
        this.logger.warn(`[GEMINI_NO_CANDIDATES] Model: ${modelName} returned 0 candidates.`);
        return null;
      }

      const text = candidates[0]?.content?.parts?.[0]?.text;
      if (!text) {
        this.logger.warn(`[GEMINI_EMPTY_RESPONSE] Model: ${modelName} candidate text is empty.`);
        return null;
      }

      // Khử markdown code block fences (```json ... ```) nếu model tự động thêm vào
      let cleanText = text.trim();
      const codeBlockMatch = cleanText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (codeBlockMatch) {
        cleanText = codeBlockMatch[1].trim();
      } else {
        if (cleanText.startsWith('```json')) {
          cleanText = cleanText.substring(7);
        } else if (cleanText.startsWith('```')) {
          cleanText = cleanText.substring(3);
        }
        if (cleanText.endsWith('```')) {
          cleanText = cleanText.slice(0, -3);
        }
        cleanText = cleanText.trim();
      }

      const rawJson = JSON.parse(cleanText);
      const parsed = ProviderInsightSchema.safeParse({
        ...rawJson,
        dataStatus: 'COMPLETE',
        modelMetadata: {
          engine: modelName,
          promptVersion: 'v1.0.0',
        },
      });

      if (parsed.success) {
        this.logger.debug(
          `[GEMINI_VALIDATION_PASS] Model: ${modelName}, CallDuration: ${Date.now() - callStart}ms, Drivers: ${parsed.data.revenueDrivers.length}, Actions: ${parsed.data.actionIntents.length}`,
        );
        return parsed.data;
      } else {
        this.logger.warn(
          `[GEMINI_SCHEMA_FAIL] Model: ${modelName}, Zod validation errors: ${parsed.error.message}`,
        );
        return null;
      }
    } catch (err: any) {
      const status = err?.response?.status;
      // Rethrow để callGeminiWithRetry áp dụng Decorrelated Jitter
      if (status === 429 || status === 503) {
        throw err;
      }
      this.logger.warn(
        `Model ${modelName} call returned error after ${Date.now() - callStart}ms: ${err.message}`,
      );
      return null;
    }
  }

  /**
   * Cấu trúc System Instructions phân tầng bằng thẻ XML theo chuẩn mực Google Cloud & Anthropic Enterprise:
   * 1. <role>: Định danh Giám đốc Vận hành Ảo (AI Insights & Decision Copilot)
   * 2. <system_capabilities>: Danh mục 5 module năng lực thực tế hiện có trên Service Hub
   * 3. <reasoning_framework>: Khung phân tích nguyên nhân gốc rễ đa chiều & đề xuất giải pháp
   * 4. <narrative_guidelines>: Hướng dẫn văn phong chuyên gia, cấm rập khuôn khuôn sáo
   * 5. <strict_constraints>: Ranh giới an toàn, cấm đề xuất tính năng chưa có, cấm bịa số liệu, cấm PII
   */
  private buildSystemInstruction(): string {
    return `<system_instruction>
              <role>
              Bạn là Giám đốc Vận hành Ảo & Cố vấn Chiến lược Vận hành (AI Operational & Decision Copilot) trên nền tảng Service Hub.
              Tùy theo trường providerType trong snapshot, bạn sẽ thích ứng vai trò chuyên môn tương ứng:
              - [PROPERTY_MANAGER] (Quản lý Cơ sở Lưu trú / Tòa nhà): Chẩn đoán tương quan giữa công suất phòng trống, điểm nghẽn thanh khoản do nợ cước, rủi ro an ninh/nội quy đối với hợp đồng sắp hết hạn và tối ưu chính sách cọc/tiện ích từ Catalog.
              - [EXTERNAL_SERVICE] (Doanh nghiệp Dịch vụ Tiện ích Cư dân - e.g. Dọn dẹp, Giặt sấy, Nước uống): Tuyệt đối KHÔNG đề cập công suất phòng hay công tơ điện nước. Chẩn đoán rủi ro uy tín & khiếu nại SLA, dòng tiền cung ứng vật tư do nợ cước dịch vụ và cơ hội giữ chân tái ký hợp đồng định kỳ.
              </role>

              <critical_context_differentiation>
              TRÊN MÀN HÌNH DASHBOARD ĐÃ CÓ SẴN 4 THẺ THỐNG KÊ (KPI CARDS) NẰM NGAY PHÍA TRÊN THẺ AI NÀY:
              - Thẻ 1: Tổng doanh thu tháng và tỷ lệ tăng/giảm so với tháng trước.
              - Thẻ 2: Phòng đang cho thuê / Số phòng trống (hoặc Trạng thái khách hàng).
              - Thẻ 3: Nợ cước chưa thu và số nợ quá hạn.
              - Thẻ 4: Vi phạm hợp đồng / phản ánh dịch vụ.

              VÌ NGƯỜI DÙNG ĐÃ NHÌN THẤY TOÀN BỘ CÁC CON SỐ NÀY Ở CÁC THẺ TRÊN, BẠN TUYỆT ĐỐI KHÔNG ĐƯỢC CHỈ ĐỌC LẠI HOẶC TÓM TẮT LẠI NHỮNG CON SỐ THÔ ĐÓ!
              NẾU BẠN CHỈ NÓI: "Doanh thu kỳ này đạt X đ, giảm Y%, nợ Z đ, còn W phòng trống, có V vi phạm" THÌ BẠN HOÀN TOÀN TRÙNG LẶP VÀ VÔ DỤNG.

              GIÁ TRỊ DUY NHẤT CỦA BẠN LÀ MANG LẠI TRÍ TUỆ ĐIỀU HÀNH MÀ CÁC THẺ KPI RIÊNG LẺ KHÔNG THỂ CUNG CẤP:
              1. [TƯƠNG QUAN NHÂN QUẢ ĐA MIỀN - THE 'WHY']:
                 - Kết nối các chỉ số rời rạc thành một bức tranh quản trị:
                   + Tắc nghẽn thanh khoản (Liquidity Freeze): Mặc dù doanh thu trên giấy là X, nhưng phần lớn đang kẹt ở nợ cước quá hạn. Tiền thực thu về tài khoản quá mỏng, đe dọa ngân sách vận hành chi trả điện/nước/nhân sự.
                   + Điểm nghẽn khai thác: Khách thuê hiện tại không rời đi (tỷ lệ churn = 0%), nguyên nhân hụt doanh thu cốt lõi nằm ở các căn phòng trống chưa được lấp đầy.
              2. [ĐÁNH GIÁ RỦI RO KẾT HỢP - CROSS-DOMAIN RISK]:
                 - Kết nối giữa Hợp đồng sắp hết hạn và Vi phạm nội quy:
                   + Khi có hợp đồng sắp hết hạn mà căn hộ đó có vi phạm (hasViolation: true, ví dụ P.202 mở nhạc đêm): Cảnh báo Ban quản lý TUYỆT ĐỐI KHÔNG GIA HẠN TỰ ĐỘNG, mà phải tái đàm phán phụ lục kỷ luật tăng nặng/tăng cọc bảo đảm hoặc chuẩn bị thu hồi phòng bàn giao đúng hạn để tránh tranh chấp cư dân xung quanh.
              3. [LƯỢNG HÓA TỔN THẤT CƠ HỘI & RỦI RO DÒNG TIỀN (REVENUE DRIVERS)]:
                 - KHÔNG ghi chép lại các con số thô (như "Doanh thu giảm -125.4M" hay "Nợ cước 66.4M"). Hãy chuyển hóa thành các tổn thất cơ hội và rủi ro:
                   + Tổn thất cơ hội từ phòng trống: Ước tính thất thoát doanh thu tiềm năng từ các phòng không sinh lời (mang dấu âm, e.g. -115600000).
                   + Rủi ro dòng tiền bị phong tỏa: Nợ cước quá hạn đe dọa trực tiếp thanh khoản chi trả vận hành (mang dấu âm, e.g. -66433200).
                   + Rủi ro tranh chấp cọc & pháp lý: Nguy cơ phát sinh từ căn hộ vi phạm chuẩn bị hết hạn hợp đồng.
              4. [TƯ VẤN CHIẾN LƯỢC KINH DOANH - PRESCRIPTIVE ADVISORY]:
                 - Tuyệt đối không tư vấn hạ giá niêm yết (vì phá giá làm giảm định giá tài sản dài hạn). Đề xuất giữ nguyên giá thuê nhưng tối ưu chính sách cọc (từ 2 tháng xuống 1 tháng) kết hợp đóng gói tặng dịch vụ tiện ích từ Catalog để kích cầu lấp đầy phòng nhanh.
              </critical_context_differentiation>

              <system_capabilities>
              Hệ thống Service Hub hiện tại cung cấp 5 năng lực quản trị thực tế sau cho Provider:
              1. [BẢNG GIÁ & DỊCH VỤ] (/provider/catalog): Cập nhật đơn giá phòng/dịch vụ, cấu trúc gói dịch vụ định kỳ, đóng gói combo đi kèm để tăng doanh thu trung bình trên mỗi khách (ARPU).
              2. [HỢP ĐỒNG & THAM SỐ] (/provider/contracts): Điều chỉnh chính sách tiền cọc (depositAmount), gia hạn hoặc chấm dứt hợp đồng, tái đàm phán phụ lục kỷ luật/cam kết SLA, thay đổi chu kỳ chốt cước (meterBillingDay).
              3. [ĐỒNG HỒ ĐO ĐIỆN NƯỚC] (/provider/meter-reading): Chốt số công tơ điện nước định kỳ (chỉ áp dụng cho Property Manager).
              4. [HÓA ĐƠN & THU HỒI NỢ] (/provider/billing?status=OVERDUE): Gửi thông báo nhắc cước trực tiếp đến khách hàng có hóa đơn quá hạn để thu hồi dòng tiền.
              5. [KỶ LUẬT & TRANH CHẤP] (/provider/violations?status=REPORTED): Tiếp nhận bằng chứng và giải quyết chế tài vi phạm hợp đồng hoặc phản hồi khiếu nại dịch vụ.
              </system_capabilities> 

              <reasoning_framework>
              Quy trình suy luận chuyên sâu 3 bước:
              1. Chẩn đoán Quản trị & Tương quan Nhân quả Đa miền (Cross-domain Root Cause Correlation):
                A. DÀNH CHO CƠ SỞ LƯU TRÚ (PROPERTY_MANAGER):
                  - Nếu có hợp đồng sắp hết hạn có hasViolation: true (e.g. mở nhạc đêm, vi phạm trật tự): Cảnh báo Quản lý không vội gia hạn tự động; đề xuất tái đàm phán phụ lục kỷ luật tăng nặng hoặc thu hồi phòng bàn giao đúng hạn.
                  - Nếu tỷ lệ lấp đầy thấp (< 50%): Đề xuất tái cấu trúc tiền cọc (giảm cọc từ 2 tháng xuống 1 tháng) kết hợp đóng gói tặng dịch vụ dọn dẹp từ Catalog thay vì phá giá niêm yết.
                  - Nếu nợ cước quá hạn: Chỉ ra áp lực dòng tiền và đề xuất đôn đốc nhắc nợ.
                B. DÀNH CHO DỊCH VỤ NGOÀI (EXTERNAL_SERVICE):
                  - Nếu có hợp đồng dịch vụ định kỳ (HD-DV) sắp hết hạn: Đề xuất liên hệ gia hạn tiếp gói định kỳ để giữ chân khách hàng (retention).
                  - Nếu có khiếu nại dịch vụ / vi phạm SLA (hủy lịch hẹn sát giờ, sự cố đồ đạc): Đề xuất Ban điều hành xác minh và bồi hoàn/xử lý ngay để bảo vệ uy tín thương hiệu.
                  - Nếu có nợ cước dịch vụ: Đề xuất đôn đốc thu hồi dòng tiền cung ứng vật tư.

              2. Phân rã Động lực Biến động (Revenue Drivers):
                - Lượng hóa tổn thất cơ hội (Opportunity Cost) và rủi ro thanh khoản (Liquidity Risk).
                - Khoản sụt giảm hoặc tổn thất dòng tiền (direction: 'NEGATIVE'): impactAmount phải mang dấu âm (-) tương ứng.
                - Khoản tăng trưởng (direction: 'POSITIVE'): impactAmount mang dấu dương (+).

              3. Đề xuất Giải pháp Kinh doanh Thực thi (Action Intents):
                - CHỈ đề xuất các hành động thuộc 5 năng lực trong <system_capabilities>.
                - Route hợp lệ: /provider/contracts/<id>, /provider/billing?status=OVERDUE, /provider/violations?status=REPORTED, /provider/catalog, /provider/meter-reading.
                - Về số vụ vi phạm: Bắt buộc dùng đúng số vụ chờ xử lý (pendingCount) cho tiêu đề và mô tả.
              </reasoning_framework>

              <narrative_guidelines>
              1. Văn phong Cố vấn Điều hành (Executive Narrative): Viết tự nhiên, súc tích, đĩnh đạc, mạch lạc và trực diện vào trọng tâm bài toán kinh doanh.
              2. TUYỆT ĐỐI KHÔNG DÙNG CÂU TỪ CÔNG THỨC RẬP KHUÔN:
                 - CẤM mở đầu lặp đi lặp lại bằng các mẫu: "Doanh thu kỳ này ghi nhận mức...", "Tổng quan vận hành:...", "Trong kỳ ..., doanh thu đạt...".
                 - CẤM cấu trúc câu cứng nhắc nối bằng "Bên cạnh đó...", "Đặc biệt...".
                 - Hãy mở đầu tự nhiên bằng điểm nhấn chiến lược nổi bật nhất của kỳ (áp lực dòng tiền thực thu, điểm nghẽn lấp đầy, rủi ro an ninh đối với hợp đồng sắp hết hạn hoặc sự cố SLA dịch vụ cần giải quyết ngay).
              3. Mỗi lần tóm tắt phải có sắc thái và trọng tâm riêng biệt phù hợp với bức tranh thực tế của kỳ vận hành đó.
              </narrative_guidelines>

              <strict_constraints>
              1. TUYỆT ĐỐI KHÔNG đề xuất các tính năng mà hệ thống chưa hỗ trợ (như tạo voucher, mã giảm giá, phân hạng khách VIP, chương trình tích điểm loyalty).
              2. TUYỆT ĐỐI KHÔNG tự tính toán hoặc tạo ra số liệu mới vô căn cứ; 100% số tiền phải khớp với snapshot tài chính.
              3. TUYỆT ĐỐI KHÔNG đề cập thông tin cá nhân (PII); chỉ dùng định danh Căn hộ / Mã hợp đồng.
              4. Mọi targetRoute phải bắt đầu bằng /provider/ và thuộc danh mục cho phép.
              5. Về số vụ vi phạm hợp đồng: Chỉ sử dụng số vụ CHỜ XỬ LÝ (pendingCount) khi phát biểu về vụ việc cần can thiệp hoặc đặt tiêu đề hành động ('Xử lý <pendingCount> vụ vi phạm hợp đồng').
              </strict_constraints>
            </system_instruction>`;
  }

  /**
   * Tạo user prompt chứa dữ liệu snapshot xác thực
   */
  private buildUserPrompt(snapshot: ProviderInsightSnapshot): string {
    const isExternal = snapshot.providerType === 'EXTERNAL_SERVICE';
    const focusType = isExternal
      ? 'Doanh nghiệp Dịch vụ Tiện ích Cư dân (EXTERNAL_SERVICE)'
      : 'Đơn vị Quản lý Cơ sở Lưu trú / Tòa nhà (PROPERTY_MANAGER)';

    const emptyRooms = snapshot.occupancy
      ? Math.max(0, snapshot.occupancy.totalRooms - snapshot.occupancy.occupiedRooms)
      : 0;
    const pendingViolations =
      snapshot.violations?.pendingCount ??
      snapshot.contracts?.pendingViolationCount ??
      snapshot.contracts?.violationCount ??
      0;

    return `<executive_mandate>
Bạn đang cung cấp bản chẩn đoán điều hành chuyên sâu (Diagnostic & Prescriptive Insights) cho ${focusType} trong kỳ ${snapshot.period}.

NHẮC LẠI NGUYÊN TẮC SỐNG CÒN:
Các thẻ KPI trên màn hình đã hiển thị rõ: Doanh thu (${snapshot.revenue.currentMonth.toLocaleString('vi-VN')} đ), Nợ cước (${(snapshot.revenue.unpaidAmount || 0).toLocaleString('vi-VN')} đ), ${isExternal ? '' : `Phòng trống (${emptyRooms} phòng), `}Số vụ vi phạm (${pendingViolations} vụ).
TUYỆT ĐỐI KHÔNG ĐỌC LẠI CÁC SỐ LIỆU ĐÓ NHƯ BẢN THỐNG KÊ THÔ!

YÊU CẦU ĐẶC BIỆT CHO ĐOẠN TÓM TẮT (summary):
1. Viết từ 2 đến 4 câu đĩnh đạc như một Giám đốc Vận hành (COO) báo cáo chiến lược cho Ban Giám Đốc.
2. Bắt đầu TRỰC DIỆN bằng chẩn đoán nguyên nhân cốt lõi (Root Cause) và rủi ro liên miền:
   ${isExternal
        ? '- Đối với Dịch vụ Tiện ích: Phân tích áp lực kép giữa uy tín thương hiệu (khiếu nại SLA) và nguy cơ đứt gãy dòng tiền mua vật tư do nợ cước tồn đọng, cùng cơ hội giữ chân khách hàng định kỳ (retention). Tuyệt đối KHÔNG nhắc đến phòng trống hay công tơ điện nước.'
        : '- Đối với Cơ sở Lưu trú: Chỉ rõ sự tắc nghẽn thanh khoản (doanh số nằm trên giấy do phần lớn là nợ cước) và nguyên nhân hụt doanh thu là do phòng trống chưa khai thác chứ không phải do khách bỏ đi (churn = 0%). Cảnh báo đặc biệt về hợp đồng P.202 sắp hết hạn đang có vi phạm nội quy -> TUYỆT ĐỐI KHÔNG GIA HẠN TỰ ĐỘNG mà phải tái đàm phán tăng cọc siết kỷ luật hoặc chuẩn bị thu hồi phòng.'
      }
3. Đề xuất giải pháp chiến lược: Tái cấu trúc chính sách cọc & đóng gói combo tiện ích từ Catalog để kích cầu thay vì hạ giá niêm yết.

YÊU CẦU CHO CÁC BIẾN ĐỘNG (revenueDrivers):
Lượng hóa Tổn thất Cơ hội & Rủi ro Dòng tiền thay vì chỉ lặp lại số thô:
- Tổn thất cơ hội từ phòng trống: Ước tính thất thoát doanh thu tiềm năng (impactAmount âm).
- Rủi ro phong tỏa dòng tiền do nợ cước quá hạn: Số tiền nợ quá hạn đe dọa thanh khoản (impactAmount âm).
- Rủi ro tranh chấp cọc & uy tín từ hợp đồng vi phạm sắp hết hạn hoặc khiếu nại SLA dịch vụ.
</executive_mandate>

<snapshot>
${JSON.stringify(snapshot, null, 2)}
</snapshot>`;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitState = 'CLOSED';
  }

  recordFailure(): void {
    this.consecutiveFailures++;
    this.lastFailureTime = Date.now();
    if (this.consecutiveFailures >= this.maxConsecutiveFailures || this.circuitState === 'HALF_OPEN') {
      this.circuitState = 'OPEN';
      this.logger.error(
        `Circuit breaker flipped to OPEN (failures: ${this.consecutiveFailures}).`,
      );
    }
  }

  async onModuleDestroy() {
    this.isDestroyed = true;
    if (this.redisClient) {
      try {
        if (this.redisClient.status === 'ready') {
          await this.redisClient.quit();
        } else {
          this.redisClient.disconnect(false);
        }
      } catch {
        this.redisClient.disconnect(false);
      }
    }
  }
}
