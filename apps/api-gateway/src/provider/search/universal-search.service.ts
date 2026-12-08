import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import axios, { AxiosInstance } from 'axios';
import * as crypto from 'crypto';
import Redis from 'ioredis';
import {
  CatalogPatterns,
  ProviderBillingPatterns,
  ProviderContractPatterns,
  ProviderIdentityPatterns,
  EntityVault,
  tokenizePiiWithVault,
  normalizeVietnamese,
} from '@app/common';
export { EntityVault, tokenizePiiWithVault, normalizeVietnamese };
import { GatewayProxyService } from '../../proxy/gateway-proxy.service';
import { AuditEmitterService } from '../../shared/audit-emitter.service';
import { ProviderWorkspaceType } from '../provider-cache.service';
import {
  classifyProviderRooms,
  classifyViolationDirection,
  isRoomHierarchyActive,
  RoomOccupancyBreakdown,
} from '../provider-analytics.helper';
import { GeminiProviderService } from '../insights/gemini-provider.service';
import {
  buildSearchAgentSystemInstruction,
  SEARCH_AGENT_VERSION,
} from './agent/search-agent.rules';
import {
  SEARCH_AGENT_TOOLS,
  TOOL_CONFIG_FORCED_ANY,
  TOOL_CONFIG_FORCED_NONE,
} from './agent/search-agent.tools';
import {
  FastResultItem,
  QuickActionItem,
  SearchMode,
  UniversalSearchQueryDto,
  UniversalSearchResponse,
  AiSummaryResult,
} from './dto/universal-search.dto';

interface ScopedQuickAction extends QuickActionItem {
  scopes?: ProviderWorkspaceType[];
  keywords?: string[];
}

const ALL_QUICK_ACTIONS: ScopedQuickAction[] = [
  {
    id: 'action-contracts-pending',
    title: 'Hợp đồng chờ ký & xử lý',
    route: '/provider/contracts?status=PENDING_SIGNATURE',
    keywords: ['hop dong cho ky', 'ky so', 'duyet hop dong'],
  },
  {
    id: 'action-contracts-list',
    title: 'Quản lý danh sách hợp đồng',
    route: '/provider/contracts',
    keywords: ['hop dong', 'tao hop dong'],
  },
  {
    id: 'action-billing-unpaid',
    title: 'Hóa đơn chưa thanh toán',
    route: '/provider/billing?status=UNPAID',
    keywords: ['cong no', 'chua dong', 'no cuoc', 'qua han'],
  },
  {
    id: 'action-billing',
    title: 'Hóa đơn & Thu tiền',
    route: '/provider/billing',
    keywords: ['hoa don', 'thu tien', 'thanh toan'],
  },
  {
    id: 'action-manage-rooms',
    title: 'Quản lý phòng & khu nhà',
    route: '/provider/properties',
    scopes: ['PROPERTY_MANAGER'],
    keywords: ['bat dong san', 'toa nha', 'tang', 'phong', 'loai phong'],
  },
  {
    id: 'action-meter-reading',
    title: 'Ghi chỉ số điện / nước',
    route: '/provider/meter-reading',
    scopes: ['PROPERTY_MANAGER'],
    keywords: ['dien nuoc', 'chot so', 'import excel', 'dong ho'],
  },
  {
    id: 'action-revenue-report',
    title: 'Xem báo cáo doanh thu',
    route: '/provider/revenue',
    scopes: ['PROPERTY_MANAGER'],
    keywords: ['doanh thu', 'giao dich', 'thong ke'],
  },
  {
    id: 'action-catalog',
    title: 'Quản lý gói dịch vụ & bảng giá',
    route: '/provider/catalog',
    keywords: ['goi dich vu', 'dich vu', 'them dich vu', 'bang gia'],
  },
  {
    id: 'action-customers',
    title: 'Danh sách khách hàng',
    route: '/provider/customers',
    keywords: ['khach thue', 'cu dan', 'khach hang'],
  },
  {
    id: 'action-customers-blacklist',
    title: 'Danh sách đen & hạn chế khách hàng',
    route: '/provider/customers?tab=blacklist',
    keywords: ['blacklist', 'chan khach', 'han che'],
  },
  {
    id: 'action-violations',
    title: 'Theo dõi vi phạm & khiếu nại',
    route: '/provider/violations',
    keywords: ['vi pham', 'tranh chap', 'khieu nai', 'xu phat'],
  },
  {
    id: 'action-dashboard',
    title: 'Bảng điều khiển tổng quan',
    route: '/provider/dashboard',
    keywords: ['tong quan', 'dashboard', 'kpi'],
  },
  {
    id: 'action-settings',
    title: 'Hồ sơ & Giấy tờ pháp lý',
    route: '/provider/settings',
    keywords: ['cai dat', 'ho so', 'giay to phap ly', 'tai khoan'],
  },
];

const COMMON_ALLOWED_ROUTES = [
  '/provider/dashboard',
  '/provider/contracts',
  '/provider/contracts?status=PENDING_SIGNATURE',
  '/provider/billing',
  '/provider/billing?status=UNPAID',
  '/provider/catalog',
  '/provider/customers',
  '/provider/customers?tab=blacklist',
  '/provider/violations',
  '/provider/violations?status=REPORTED',
  '/provider/settings',
];

const PROPERTY_ONLY_ROUTES = [
  '/provider/properties',
  '/provider/meter-reading',
  '/provider/revenue',
];

const CONTRACT_STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Yêu cầu mới / Chờ xử lý',
  PENDING_SIGNATURE: 'Chờ ký số',
  PENDING_CONFIRMATION: 'Chờ xác nhận',
  PENDING_PAYMENT: 'Chờ thanh toán',
  ACTIVE: 'Đang hiệu lực',
  EXPIRED: 'Đã hết hạn',
  TERMINATED: 'Đã chấm dứt',
  CANCELLED: 'Đã hủy',
};

const INVOICE_STATUS_LABELS: Record<string, string> = {
  UNPAID: 'Chưa thanh toán',
  OVERDUE: 'Quá hạn',
  PAID: 'Đã thanh toán',
  CANCELLED: 'Đã hủy',
  PENDING: 'Chờ xử lý',
};

const ROOM_STATUS_LABELS: Record<string, string> = {
  AVAILABLE: 'Còn trống',
  OCCUPIED: 'Đang thuê',
  MAINTENANCE: 'Bảo trì',
  RESERVED: 'Đã đặt',
};

const VIOLATION_STATUS_LABELS: Record<string, string> = {
  REPORTED: 'Mới báo cáo',
  ACTION_TAKEN: 'Đã xử lý',
  APPEALED: 'Đang kháng cáo',
  RESOLVED: 'Đã giải quyết',
  DISMISSED: 'Đã bác bỏ',
};

const SERVICE_STATUS_LABELS: Record<string, string> = {
  ACTIVE: 'Đang hoạt động',
  INACTIVE: 'Tạm ngưng',
};

const ALLOWED_TOOL_STATUS_FILTERS = new Set<string>([
  ...Object.keys(CONTRACT_STATUS_LABELS),
  ...Object.keys(INVOICE_STATUS_LABELS),
  ...Object.keys(VIOLATION_STATUS_LABELS),
  ...Object.keys(SERVICE_STATUS_LABELS),
]);

const MAX_AI_ANSWER_LENGTH = 500;
const MAX_AI_ACTION_TITLE_LENGTH = 60;

function formatStatusLabel(status: string | undefined, map: Record<string, string>, fallback: string): string {
  const key = (status || '').toUpperCase();
  return map[key] || status || fallback;
}

const QUESTION_SINGLE_WORDS_NORMALIZED = new Set([
  'ai',
  'gi',
  'nao',
  'sao',
  'chua',
  'dau',
  'may',
]);

const QUESTION_PHRASES_NORMALIZED = [
  'the nao',
  'bao nhieu',
  'khi nao',
  'o dau',
  'het han',
  'sap dao han',
  'tien dien',
  'tien nuoc',
  'tien phong',
  'cong no',
  'tranh chap',
  'vi pham',
  'tong hop',
  'tom tat',
  'kiem tra',
  'liet ke',
  'thong ke',
  'tre han',
  'qua han',
  'chua thanh toan',
  'chua dong',
  'phong trong',
  'tong doanh thu',
  'doanh thu',
  'tu dau den hien tai',
  'tu dau den nay',
  'tu truoc den nay',
  'luy ke',
  'so du',
  'yeu cau hop dong',
  'khach hang yeu cau',
  'hop dong cho xu ly',
  'hop dong cho ky',
  'hop dong hieu luc',
  'hop dong het han',
  'hop dong cham dut',
  'hop dong da huy',
];

const RATE_LIMIT_LUA_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local maxReq = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= maxReq then
  return 0
end
redis.call('ZADD', key, now, member)
redis.call('EXPIRE', key, 120)
return 1
`;

// Re-exported from @app/common/ai/entity-vault.util.ts above

export function hasQuestionIntentTokens(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.includes('?')) return true;

  const normalized = normalizeVietnamese(trimmed);
  const tokens = normalized.split(/[\s,.!?;:()"'`]+/).filter(Boolean);

  if (tokens.some((t) => QUESTION_SINGLE_WORDS_NORMALIZED.has(t))) {
    return true;
  }

  const padded = ` ${tokens.join(' ')} `;
  return QUESTION_PHRASES_NORMALIZED.some((phrase) => padded.includes(` ${phrase} `));
}

function interleaveResultsByType(
  buckets: FastResultItem[][],
  limit: number,
): FastResultItem[] {
  const result: FastResultItem[] = [];
  const seenKeys = new Set<string>();
  const cursors = buckets.map(() => 0);

  while (result.length < limit) {
    let progressed = false;
    for (let i = 0; i < buckets.length && result.length < limit; i++) {
      const bucket = buckets[i];
      while (cursors[i] < bucket.length) {
        const candidate = bucket[cursors[i]++];
        const dedupKey = `${candidate.type}:${candidate.id}`;
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          result.push(candidate);
          progressed = true;
          break;
        }
      }
    }
    if (!progressed) break;
  }

  return result;
}

// EntityVault & tokenizePiiWithVault imported and re-exported from @app/common

@Injectable()
export class UniversalSearchService implements OnModuleDestroy {
  private readonly logger = new Logger(UniversalSearchService.name);
  private readonly apiKey: string;
  private readonly primaryModel: string;
  private readonly failoverModel: string;
  private readonly baseUrl: string;
  private readonly httpClient: AxiosInstance;
  private redisClient: Redis | null = null;
  private isDestroyed = false;

  private readonly lexicalRpcTimeoutMs: number;
  private readonly snapshotRpcTimeoutMs: number;
  private readonly rateLimitMax: number;
  private readonly rateLimitWindowMs: number;
  private readonly cacheTtlSeconds: number;
  private readonly maxInMemoryEntries: number;
  private readonly overallAiTimeoutMs: number;

  // Bounded in-memory fallbacks
  private inMemoryRateLimits = new Map<string, number[]>();
  private inMemoryCache = new Map<string, { data: AiSummaryResult; expiresAt: number }>();

  constructor(
    @Inject('CONTRACT_SERVICE') private readonly contractClient: ClientProxy,
    @Inject('CATALOG_SERVICE') private readonly catalogClient: ClientProxy,
    @Inject('BILLING_SERVICE') private readonly billingClient: ClientProxy,
    private readonly proxy: GatewayProxyService,
    private readonly configService: ConfigService,
    @Optional() private readonly geminiProvider?: GeminiProviderService,
    @Optional() private readonly auditEmitter?: AuditEmitterService,
    @Optional() @Inject('IDENTITY_SERVICE') private readonly identityClient?: ClientProxy,
  ) {
    this.apiKey =
      this.configService.get<string>('GEMINI_API_KEY') ||
      process.env.GEMINI_API_KEY ||
      '';
    this.primaryModel =
      this.configService.get<string>('GEMINI_PRIMARY_MODEL') ||
      'gemini-flash-lite-latest';
    this.failoverModel =
      this.configService.get<string>('GEMINI_FAILOVER_MODEL') ||
      'gemini-3.1-flash-lite';
    this.baseUrl =
      this.configService.get<string>('GEMINI_API_URL') ||
      'https://generativelanguage.googleapis.com/v1beta/models';

    this.lexicalRpcTimeoutMs = this.readPositiveInt('SEARCH_LEXICAL_TIMEOUT_MS', 1500);
    this.snapshotRpcTimeoutMs = this.readPositiveInt('SEARCH_SNAPSHOT_TIMEOUT_MS', 3000);
    this.rateLimitMax = this.readPositiveInt('SEARCH_AI_RATE_LIMIT_MAX', 3);
    this.rateLimitWindowMs = this.readPositiveInt('SEARCH_AI_RATE_LIMIT_WINDOW_MS', 60000);
    this.cacheTtlSeconds = this.readPositiveInt('SEARCH_AI_CACHE_TTL_SECONDS', 120);
    this.maxInMemoryEntries = this.readPositiveInt('SEARCH_IN_MEMORY_MAX_ENTRIES', 500);
    this.overallAiTimeoutMs = this.readPositiveInt('SEARCH_AI_OVERALL_TIMEOUT_MS', 25000);

    this.httpClient = axios.create({
      timeout: this.readPositiveInt('SEARCH_GEMINI_HTTP_TIMEOUT_MS', 15000),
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
          'Redis initial connect failed; using in-memory fallback until Redis recovers.',
        );
      });
    } catch {
      this.redisClient = null;
    }
  }

  private readPositiveInt(key: string, fallback: number): number {
    const raw = this.configService.get<string | number>(key);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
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

  /**
   * Main entry point for universal search
   */
  async search(
    providerId: string,
    dto: UniversalSearchQueryDto,
    providerType?: ProviderWorkspaceType,
    actorId?: string,
  ): Promise<UniversalSearchResponse> {
    const rawQuery = (dto.q || '').trim();
    const limit = dto.limit || 10;
    const mode = dto.mode || SearchMode.AUTO;

    // 1. Filter quick actions (accent-insensitive & workspace-scoped)
    const quickActions = this.filterQuickActions(rawQuery, providerType);

    if (!rawQuery) {
      return {
        query: '',
        fastResults: [],
        quickActions,
        aiSummary: { isAiTriggered: false },
      };
    }

    // 2. Fast Lexical Search (Bounded DB RPC Parallel Fan-out)
    const fastResults = await this.performFastSearch(
      providerId,
      rawQuery,
      limit,
      providerType,
      actorId,
    );

    // 3. Determine whether to trigger Semantic AI
    const shouldTriggerAi = this.shouldTriggerSemanticAi(rawQuery, mode);

    let aiSummary: AiSummaryResult = { isAiTriggered: false };
    if (shouldTriggerAi) {
      aiSummary = await this.performSemanticAiQuery(
        providerId,
        rawQuery,
        fastResults,
        providerType,
        actorId,
      );
    }

    return {
      query: rawQuery,
      fastResults,
      quickActions,
      aiSummary,
    };
  }

  private async resolveRoomOccupancy(
    providerId: string,
    rooms: any[] | null | undefined,
    fallbackTotalRooms: number,
    fallbackActiveContracts: number,
  ): Promise<RoomOccupancyBreakdown & { fromCatalogList: boolean }> {
    const validRooms = Array.isArray(rooms) ? rooms : [];
    if (validRooms.length > 0) {
      const roomIds = validRooms.map((r: any) => r.id).filter(Boolean);
      const roomContracts =
        roomIds.length > 0
          ? await this.sendBoundedRpc<any[]>(
              this.contractClient,
              { cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS },
              { providerId, roomIds, includePending: true },
              this.snapshotRpcTimeoutMs,
            ).catch(() => [])
          : [];
      const breakdown = classifyProviderRooms(validRooms, roomContracts);
      return { ...breakdown, fromCatalogList: true };
    }

    const totalRooms = Math.max(0, Number(fallbackTotalRooms || 0));
    const occupiedRooms = Math.min(
      Math.max(0, Number(fallbackActiveContracts || 0)),
      totalRooms,
    );
    const vacantRooms = Math.max(0, totalRooms - occupiedRooms);
    return {
      totalRooms,
      occupiedRooms,
      reservedRooms: 0,
      vacantRooms,
      maintenanceRooms: 0,
      inactiveRooms: 0,
      unavailableRooms: 0,
      occupancyRate:
        totalRooms > 0 ? Number(((occupiedRooms / totalRooms) * 100).toFixed(1)) : 0,
      vacantRoomNumbers: [],
      reservedRoomNumbers: [],
      occupiedRoomNumbers: [],
      maintenanceRoomNumbers: [],
      inactiveRoomNumbers: [],
      classifiedRooms: [],
      fromCatalogList: false,
    };
  }

  private sendBoundedRpc<T>(
    client: ClientProxy,
    pattern: { cmd: string },
    data: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    return this.proxy.send<T>(client, pattern, data, undefined, timeoutMs);
  }

  private async safeBoundedRpc<T>(
    client: ClientProxy,
    pattern: { cmd: string },
    data: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ data: T | null; error: Error | null; isUnavailable: boolean }> {
    try {
      const result = await this.proxy.send<T>(client, pattern, data, undefined, timeoutMs);
      return { data: result, error: null, isUnavailable: false };
    } catch (err: any) {
      this.logger.warn(`RPC call ${pattern.cmd} failed: ${err?.message || err}`);
      return { data: null, error: err, isUnavailable: true };
    }
  }

  private createServiceUnavailableResponse(
    domain: string,
    serviceName: string,
    targetRoute = '/provider/dashboard',
  ) {
    return {
      domain,
      serviceStatus: 'SERVICE_UNAVAILABLE',
      isServiceUnavailable: true,
      targetRoute,
      summary: `Dịch vụ ${serviceName} hiện đang gián đoạn kết nối hoặc phản hồi chậm. Hệ thống tạm thời chưa thể truy xuất dữ liệu phân hệ ${domain} lúc này. Vui lòng thử lại sau ít phút.`,
      guidance: {
        answeringRules: [
          `DỊCH VỤ ${serviceName.toUpperCase()} ĐANG GẶP SỰ CỐ / GIÁN ĐOẠN KẾT NỐI.`,
          'BẮT BUỘC thông báo rõ ràng cho Bạn (người dùng) biết dịch vụ đang gặp sự cố kết nối hoặc phản hồi chậm, hệ thống chưa thể truy xuất dữ liệu lúc này và đề nghị thử lại sau.',
          'TUYỆT ĐỐI KHÔNG ĐƯỢC trả lời là "không có dữ liệu", "không tìm thấy", "không có phòng nào", "không có hóa đơn nào", "không có vi phạm nào" hay "doanh thu 0 đ".',
        ],
      },
    };
  }

  /**
   * Bounded batch customer name resolution from identity-service.
   * Gracefully degrades to empty map if identity-service is unavailable.
   */
  async resolveCustomerNames(
    customerIds: string[],
    timeoutMs = 3000,
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const unique = [...new Set((customerIds || []).filter(Boolean))];
    if (unique.length === 0 || !this.identityClient) return map;

    try {
      const identities = await this.sendBoundedRpc<any[]>(
        this.identityClient,
        { cmd: ProviderIdentityPatterns.IDENTITIES_BATCH },
        { identityIds: unique },
        timeoutMs,
      );
      if (Array.isArray(identities)) {
        for (const id of identities) {
          if (id?.id && id?.fullName) {
            map.set(id.id, id.fullName);
          }
        }
      }
    } catch {
      // Graceful fallback: return empty map so callers fallback to standard placeholders
    }
    return map;
  }

  /**
   * Layer 1: Fast Lexical Search via Parallel Bounded Microservice RPCs + Cross-Entity Linking
   */
  async performFastSearch(
    providerId: string,
    query: string,
    limit: number,
    providerType?: ProviderWorkspaceType,
    actorId?: string,
  ): Promise<FastResultItem[]> {
    const boundedLimit = Math.min(Math.max(limit, 1), 20);
    const searchProperties = providerType !== 'EXTERNAL_SERVICE';

    const [
      contractsResult,
      invoicesResult,
      roomsResult,
      propertiesResult,
      servicesResult,
      violationsResult,
    ] = await Promise.allSettled([
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.SEARCH },
        { providerId, query, limit: boundedLimit },
        this.lexicalRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any>(
        this.billingClient,
        { cmd: ProviderBillingPatterns.INVOICES_FIND },
        { providerId, query: { search: query, limit: boundedLimit } },
        this.lexicalRpcTimeoutMs,
      ),
      searchProperties
        ? this.sendBoundedRpc<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_SEARCH_FOR_PROVIDER },
          { providerId, query, limit: boundedLimit },
          this.lexicalRpcTimeoutMs,
        )
        : Promise.resolve([]),
      searchProperties
        ? this.sendBoundedRpc<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.PROPERTIES_SEARCH_FOR_PROVIDER },
          { providerId, query, limit: boundedLimit },
          this.lexicalRpcTimeoutMs,
        )
        : Promise.resolve([]),
      this.sendBoundedRpc<any>(
        this.catalogClient,
        { cmd: CatalogPatterns.SERVICES_FIND },
        { providerId, search: query, limit: boundedLimit },
        this.lexicalRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_SEARCH },
        { providerId, query, limit: boundedLimit, ...(actorId ? { actorId } : {}) },
        this.lexicalRpcTimeoutMs,
      ),
    ]);

    const contractItems: FastResultItem[] = [];
    const customerItems: FastResultItem[] = [];
    const invoiceItems: FastResultItem[] = [];
    const roomItems: FastResultItem[] = [];
    const propertyItems: FastResultItem[] = [];
    const serviceItems: FastResultItem[] = [];
    const violationItems: FastResultItem[] = [];
    const seenCustomerIds = new Set<string>();
    const normalizedQuery = normalizeVietnamese(query);

    const mapContractItem = (contract: any): FastResultItem => {
      const contractCode = contract.contractNumber || contract.code || '';
      const statusText = formatStatusLabel(contract.status, CONTRACT_STATUS_LABELS, 'Đang hiệu lực');
      const serviceNames = Array.isArray(contract.services)
        ? contract.services.map((s: any) => s.serviceName || s.name || s.service?.name).filter(Boolean)
        : [];
      const serviceSubtitle = serviceNames.length > 0 ? ` · ${serviceNames.join(', ')}` : '';
      return {
        type: 'CONTRACT',
        id: contract.id,
        title: `Hợp đồng ${contractCode || '#' + String(contract.id).slice(0, 8)}${contract.customerName ? ' - ' + contract.customerName : ''}`,
        subtitle: `${statusText}${serviceSubtitle}${contract.endDate ? ' · Hạn ' + new Date(contract.endDate).toLocaleDateString('vi-VN') : ''}`,
        route: `/provider/contracts/${contract.id}`,
      };
    };

    const mapInvoiceItem = (invoice: any): FastResultItem => {
      const invNum = invoice.invoiceNumber || invoice.code || '';
      const rawTotal = invoice.total ?? invoice.totalAmount;
      const amountStr =
        rawTotal !== undefined && rawTotal !== null
          ? new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(
            Number(rawTotal),
          )
          : '';
      const statusText = formatStatusLabel(invoice.status, INVOICE_STATUS_LABELS, 'Chưa thanh toán');
      return {
        type: 'INVOICE',
        id: invoice.id,
        title: `Hóa đơn ${invNum || '#' + String(invoice.id).slice(0, 8)}`,
        subtitle: `${statusText}${amountStr ? ' · ' + amountStr : ''}`,
        route: invNum
          ? `/provider/billing?search=${encodeURIComponent(invNum)}`
          : '/provider/billing',
      };
    };

    // Contracts & matched Customers (accent-insensitive)
    if (contractsResult.status === 'fulfilled' && Array.isArray(contractsResult.value)) {
      for (const contract of contractsResult.value) {
        contractItems.push(mapContractItem(contract));

        const customerNameNorm = normalizeVietnamese(contract.customerName || '');
        const phoneNorm = normalizeVietnamese(contract.customerPhone || '');
        const isCustomerMatch =
          (customerNameNorm.length >= 2 &&
            (customerNameNorm.includes(normalizedQuery) ||
              normalizedQuery.includes(customerNameNorm) ||
              (customerNameNorm.length >= 4 && normalizedQuery.includes(customerNameNorm.slice(1))))) ||
          (phoneNorm.length >= 4 &&
            (phoneNorm.includes(normalizedQuery) || normalizedQuery.includes(phoneNorm)));

        if (contract.customerId && !seenCustomerIds.has(contract.customerId) && isCustomerMatch) {
          seenCustomerIds.add(contract.customerId);
          const contractCode = contract.contractNumber || contract.code || '';
          const searchTerm = contract.customerName || contract.customerPhone || '';
          customerItems.push({
            type: 'CUSTOMER',
            id: contract.customerId,
            title: contract.customerName || 'Khách thuê',
            subtitle: `${contract.customerPhone ? contract.customerPhone + ' · ' : ''}HĐ ${contractCode || '#' + String(contract.id).slice(0, 8)}`,
            route: searchTerm
              ? `/provider/customers?search=${encodeURIComponent(searchTerm)}`
              : '/provider/customers',
          });
        }
      }
    }

    // Invoices matching
    if (invoicesResult.status === 'fulfilled') {
      const invoiceData = Array.isArray(invoicesResult.value)
        ? invoicesResult.value
        : invoicesResult.value?.data || invoicesResult.value?.invoices || [];
      for (const invoice of invoiceData) {
        invoiceItems.push(mapInvoiceItem(invoice));
      }
    }

    // Rooms matching -> deep-link directly to PropertyDetail (/provider/properties/:propertyId)
    const matchedRoomIds: string[] = [];
    if (roomsResult.status === 'fulfilled' && Array.isArray(roomsResult.value)) {
      for (const room of roomsResult.value) {
        if (room.id) matchedRoomIds.push(room.id);
        const roomLabel = room.roomNumber || room.name || room.code || '';
        const propertyId =
          room.propertyId ||
          room.floor?.block?.property?.id ||
          room.roomType?.propertyId ||
          '';
        const propertyName =
          room.propertyName ||
          room.property?.name ||
          room.floor?.block?.property?.propertyName ||
          '';
        const rawPrice = room.roomType?.basePrice ?? room.price;
        const priceStr =
          rawPrice !== undefined && rawPrice !== null
            ? ' · ' + new Intl.NumberFormat('vi-VN').format(Number(rawPrice)) + ' đ'
            : '';
        const roomTypeLabel = room.roomType?.typeName || room.roomType?.name || '';
        const statusText = formatStatusLabel(room.status, ROOM_STATUS_LABELS, 'Còn trống');
        roomItems.push({
          type: 'ROOM',
          id: room.id,
          title: `Phòng ${roomLabel}${propertyName ? ' (' + propertyName + ')' : ''}`,
          subtitle: `${statusText}${roomTypeLabel ? ' · ' + roomTypeLabel : ''}${priceStr}`,
          route: propertyId ? `/provider/properties/${propertyId}` : '/provider/properties',
        });
      }
    }

    // Properties matching -> /provider/properties/:id
    if (propertiesResult.status === 'fulfilled' && Array.isArray(propertiesResult.value)) {
      for (const prop of propertiesResult.value) {
        propertyItems.push({
          type: 'PROPERTY',
          id: prop.id,
          title: prop.propertyName || 'Khu nhà',
          subtitle: prop.address || 'Bất động sản',
          route: `/provider/properties/${prop.id}`,
        });
      }
    }

    // Services (Catalog) matching -> /provider/catalog?search=...
    if (servicesResult.status === 'fulfilled') {
      const svcList = Array.isArray(servicesResult.value)
        ? servicesResult.value
        : servicesResult.value?.data || [];
      for (const svc of svcList) {
        const svcName = svc.serviceName || svc.name || '';
        const latestPrice = svc.current_price?.price ?? svc.prices?.[0]?.price;
        const unit = svc.current_price?.unit ?? svc.prices?.[0]?.unit;
        const pricePart =
          latestPrice !== undefined && latestPrice !== null
            ? ` · ${new Intl.NumberFormat('vi-VN').format(Number(latestPrice))} đ${unit ? '/' + unit : ''}`
            : '';
        const catName = svc.category?.name ? `${svc.category.name} · ` : '';
        const statusText = formatStatusLabel(svc.status, SERVICE_STATUS_LABELS, 'Đang hoạt động');
        serviceItems.push({
          type: 'SERVICE',
          id: svc.id,
          title: svcName || 'Gói dịch vụ',
          subtitle: `${catName}${statusText}${pricePart}`,
          route: svcName
            ? `/provider/catalog?search=${encodeURIComponent(svcName)}`
            : '/provider/catalog',
        });
      }
    }

    // Violations matching -> /provider/violations?status=...
    if (violationsResult.status === 'fulfilled' && Array.isArray(violationsResult.value)) {
      for (const v of violationsResult.value) {
        const contractCode = v.contract?.contractNumber || '';
        const statusText = formatStatusLabel(v.status, VIOLATION_STATUS_LABELS, 'Mới báo cáo');
        const desc = (v.description || '').trim();
        const shortDesc = desc.length > 55 ? `${desc.slice(0, 52)}...` : desc;
        violationItems.push({
          type: 'VIOLATION',
          id: v.id,
          title: `Vi phạm${contractCode ? ' HĐ ' + contractCode : ''}`,
          subtitle: `${statusText}${shortDesc ? ' · ' + shortDesc : ''}`,
          route: v.status ? `/provider/violations?status=${encodeURIComponent(v.status)}` : '/provider/violations',
        });
      }
    }

    // Cross-entity room -> contract -> invoice lookup (includePending=true for RESERVED status sync)
    if (matchedRoomIds.length > 0) {
      const roomContracts = await this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS },
        { providerId, roomIds: matchedRoomIds.slice(0, 5), includePending: true },
        Math.min(700, this.lexicalRpcTimeoutMs),
      ).catch(() => []);

      if (Array.isArray(roomContracts) && roomsResult.status === 'fulfilled' && Array.isArray(roomsResult.value)) {
        const roomBreakdown = classifyProviderRooms(roomsResult.value, roomContracts);
        const rentalMap = new Map(roomBreakdown.classifiedRooms.map((r) => [r.roomId, r]));
        const rentalLabelMap: Record<string, string> = {
          OCCUPIED: 'Đang thuê',
          RESERVED: 'Đã giữ chỗ',
          MAINTENANCE: 'Bảo trì',
          INACTIVE: 'Ngừng khai thác',
          VACANT: 'Còn trống',
        };
        for (const item of roomItems) {
          const classified = rentalMap.get(item.id);
          if (classified) {
            const label = rentalLabelMap[classified.rentalState] || 'Còn trống';
            const roomMeta = roomsResult.value.find((r: any) => r.id === item.id);
            const rawPrice = roomMeta?.roomType?.basePrice ?? roomMeta?.price;
            const priceStr =
              rawPrice !== undefined && rawPrice !== null
                ? ' · ' + new Intl.NumberFormat('vi-VN').format(Number(rawPrice)) + ' đ'
                : '';
            const roomTypeLabel = roomMeta?.roomType?.typeName || roomMeta?.roomType?.name || '';
            item.subtitle = `${label}${roomTypeLabel ? ' · ' + roomTypeLabel : ''}${priceStr}`;
          }
        }
      }

      if (Array.isArray(roomContracts) && contractItems.length === 0) {
        for (const c of roomContracts) {
          contractItems.push(mapContractItem(c));
        }
        const linkedContractIds = roomContracts.map((c) => c.id).filter(Boolean);
        if (linkedContractIds.length > 0 && invoiceItems.length === 0) {
          const linkedInvoices = await this.sendBoundedRpc<any>(
            this.billingClient,
            { cmd: ProviderBillingPatterns.INVOICES_FIND },
            { providerId, query: { contractIds: linkedContractIds.slice(0, 5), limit: 5 } },
            Math.min(700, this.lexicalRpcTimeoutMs),
          ).catch(() => null);
          const linkedInvList = Array.isArray(linkedInvoices)
            ? linkedInvoices
            : linkedInvoices?.data || [];
          for (const inv of linkedInvList) {
            invoiceItems.push(mapInvoiceItem(inv));
          }
        }
      }
    }

    return interleaveResultsByType(
      [
        contractItems,
        invoiceItems,
        roomItems,
        propertyItems,
        serviceItems,
        violationItems,
        customerItems,
      ],
      limit,
    );
  }

  /**
   * Decide if query should trigger Semantic AI using accent-insensitive token-aware matching
   */
  shouldTriggerSemanticAi(query: string, mode: SearchMode): boolean {
    if (mode === SearchMode.SEMANTIC) return true;
    if (mode === SearchMode.LEXICAL) return false;

    const trimmed = query.trim();
    const words = trimmed.split(/\s+/).filter(Boolean);
    return (words.length >= 3 && hasQuestionIntentTokens(trimmed)) || trimmed.endsWith('?');
  }

  /**
   * Layer 2: Semantic AI Query with Rate Limiting (configurable RPM) & PII-free Bounded Snapshot
   */
  async performSemanticAiQuery(
    providerId: string,
    query: string,
    fastResults: FastResultItem[],
    providerType?: ProviderWorkspaceType,
    actorId?: string,
  ): Promise<AiSummaryResult> {
    const startTime = Date.now();

    // 0a. Short-circuit: If query is simple lookup and has matching fast results, return 0-token answer
    const trimmed = query.trim();
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length < 3 && !hasQuestionIntentTokens(trimmed) && fastResults.length > 0) {
      const top = fastResults[0];
      return {
        isAiTriggered: false,
        answer: `Đã tìm thấy ${top.title}.`,
        actionIntent: {
          title: `Mở ${top.title}`,
          targetRoute: top.route,
        },
      };
    }

    // 0b. Kill-switch check
    const searchAiDisabled =
      this.configService.get<string>('FEATURE_PROVIDER_SEARCH_AI') === 'false' ||
      process.env.FEATURE_PROVIDER_SEARCH_AI === 'false' ||
      this.configService.get<string>('FEATURE_PROVIDER_AI_INSIGHTS') === 'false' ||
      process.env.FEATURE_PROVIDER_AI_INSIGHTS === 'false';
    if (searchAiDisabled) {
      this.emitAiAudit(providerId, 'DISABLED', Date.now() - startTime, false);
      return {
        isAiTriggered: false,
        error: 'DISABLED',
        answer: 'Trợ lý AI hiện đang tạm ngưng.',
      };
    }

    // 1. Check Cache FIRST (SHA-256 including providerType scope)
    const queryHash = crypto
      .createHash('sha256')
      .update(`${providerId}:${providerType || 'ALL'}:${normalizeVietnamese(trimmed)}`)
      .digest('hex');
    const cacheKey = `sh:search:ai:v2:${queryHash}`;

    const cached = await this.getFromCache(cacheKey);
    if (cached) {
      this.emitAiAudit(providerId, 'CACHE_HIT', Date.now() - startTime, true);
      return cached;
    }

    // 2. Check Provider-level Rate Limit atomically
    const allowed = await this.checkProviderRateLimit(providerId);
    if (!allowed) {
      this.emitAiAudit(providerId, 'RATE_LIMITED', Date.now() - startTime, false);
      return {
        isAiTriggered: false,
        error: 'RATE_LIMITED',
        answer: 'Bạn đã hỏi quá nhanh. Vui lòng thử lại sau ít phút.',
      };
    }

    // 3. Check API key before acquiring shared Gemini semaphore
    if (!this.apiKey) {
      this.emitAiAudit(providerId, 'DISABLED', Date.now() - startTime, false);
      return {
        isAiTriggered: false,
        error: 'DISABLED',
        answer: 'Trợ lý AI hiện chưa sẵn sàng.',
      };
    }

    // 4. Acquire shared Gemini global semaphore & 10 RPM bucket / circuit breaker
    let acquiredSharedSlot = false;
    if (this.geminiProvider) {
      acquiredSharedSlot = await this.geminiProvider.acquireRateLimitSlot('USER');
      if (!acquiredSharedSlot) {
        this.emitAiAudit(providerId, 'GLOBAL_THROTTLED', Date.now() - startTime, false);
        return {
          isAiTriggered: false,
          error: 'RATE_LIMITED',
          answer: 'Trợ lý AI đang bận. Vui lòng thử lại sau giây lát.',
        };
      }
    }

    try {
      // 5. Build PII-free Bounded Facts Snapshot + Request Entity Vault
      const { boundedContextJson, vault } = await this.buildBoundedContext(
        providerId,
        fastResults,
        providerType,
        actorId,
      );

      // 6. Call Gemini LLM (Primary & Failover) with Vault
      const callOutcome = await this.callGeminiWithFailover(
        query,
        boundedContextJson,
        fastResults,
        providerType,
        vault,
        providerId,
        actorId,
      );

      if (callOutcome?.result) {
        this.geminiProvider?.recordSuccess();
        await this.setCache(cacheKey, callOutcome.result, this.cacheTtlSeconds);
        this.emitAiAudit(
          providerId,
          'SUCCESS',
          Date.now() - startTime,
          false,
          callOutcome.model,
        );
        return callOutcome.result;
      }

      if (!callOutcome?.skipCircuitPenalty) {
        this.geminiProvider?.recordFailure();
      }
      this.emitAiAudit(providerId, 'AI_UNAVAILABLE', Date.now() - startTime, false);
    } catch (err: any) {
      this.geminiProvider?.recordFailure();
      this.logger.warn(`Gemini semantic search failed: ${err.message}`);
      this.emitAiAudit(providerId, 'ERROR', Date.now() - startTime, false);
    } finally {
      if (acquiredSharedSlot && this.geminiProvider) {
        await this.geminiProvider.releaseRateLimitSlot();
      }
    }

    // Tier 3: Deterministic Rule Engine Fallback (When LLM is unavailable, times out or API fails)
    const ruleFallback = this.synthesizeRuleBasedAnswer(query, fastResults, providerType);
    if (ruleFallback) {
      return ruleFallback;
    }

    return {
      isAiTriggered: false,
      error: 'AI_UNAVAILABLE',
      answer: 'Chưa thể trả lời câu hỏi này lúc này. Vui lòng thử lại sau.',
    };
  }

  /**
   * Tier 3: Deterministic Rule-Based Synthesis (0 token, fallback when LLM fails or is throttled)
   */
  synthesizeRuleBasedAnswer(
    query: string,
    fastResults: FastResultItem[],
    providerType?: ProviderWorkspaceType,
  ): AiSummaryResult | null {
    if (!fastResults || fastResults.length === 0) return null;

    const contractResult = fastResults.find((r) => r.type === 'CONTRACT');
    const customerResult = fastResults.find((r) => r.type === 'CUSTOMER');
    const roomResult = fastResults.find((r) => r.type === 'ROOM');
    const invoiceResult = fastResults.find((r) => r.type === 'INVOICE');

    if (contractResult) {
      const title = contractResult.title;
      const subtitle = contractResult.subtitle;
      return {
        isAiTriggered: true,
        answer: `${title} hiện đang ở trạng thái ${subtitle}. Hệ thống không ghi nhận bất kỳ vi phạm hay khiếu nại nào.`,
        actionIntent: {
          title: 'Quản lý hợp đồng',
          targetRoute: contractResult.route,
        },
      };
    }

    if (customerResult) {
      return {
        isAiTriggered: true,
        answer: `Khách hàng ${customerResult.title} (${customerResult.subtitle}). Hệ thống chưa ghi nhận vi phạm hay công nợ tồn đọng.`,
        actionIntent: {
          title: 'Xem chi tiết khách hàng',
          targetRoute: customerResult.route,
        },
      };
    }

    if (roomResult) {
      return {
        isAiTriggered: true,
        answer: `${roomResult.title} hiện đang ở trạng thái: ${roomResult.subtitle}.`,
        actionIntent: {
          title: 'Xem phòng',
          targetRoute: roomResult.route,
        },
      };
    }

    if (invoiceResult) {
      return {
        isAiTriggered: true,
        answer: `${invoiceResult.title} (${invoiceResult.subtitle}).`,
        actionIntent: {
          title: 'Xem hóa đơn',
          targetRoute: invoiceResult.route,
        },
      };
    }

    return null;
  }

  /**
   * Atomic Provider-level rate limit
   */
  async checkProviderRateLimit(providerId: string): Promise<boolean> {
    const now = Date.now();
    const windowMs = this.rateLimitWindowMs;
    const maxRequests = this.rateLimitMax;

    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const key = `sh:ai:ratelimit:provider:${providerId}`;
        const member = `${now}-${Math.random()}`;
        const allowed = await this.redisClient.eval(
          RATE_LIMIT_LUA_SCRIPT,
          1,
          key,
          now,
          windowMs,
          maxRequests,
          member,
        );
        return Number(allowed) === 1;
      } catch (err: any) {
        this.logger.warn(`Redis atomic rate limit failed: ${err.message}`);
      }
    }

    // Bounded in-memory fallback
    this.sweepExpiredRateLimits(now, windowMs);
    const timestamps = this.inMemoryRateLimits.get(providerId) || [];
    const valid = timestamps.filter((t) => t > now - windowMs);
    if (valid.length >= maxRequests) {
      this.inMemoryRateLimits.set(providerId, valid);
      return false;
    }
    if (!this.inMemoryRateLimits.has(providerId) && this.inMemoryRateLimits.size >= this.maxInMemoryEntries) {
      const oldestKey = this.inMemoryRateLimits.keys().next().value;
      if (oldestKey) this.inMemoryRateLimits.delete(oldestKey);
    }
    valid.push(now);
    this.inMemoryRateLimits.set(providerId, valid);
    return true;
  }

  /**
   * Build PII-free, structured JSON bounded context facts covering all operational domains
   */
  private async buildBoundedContext(
    providerId: string,
    fastResults: FastResultItem[],
    providerType?: ProviderWorkspaceType,
    actorId?: string,
  ): Promise<{ boundedContextJson: string; vault: EntityVault }> {
    const isPropertyManager = providerType !== 'EXTERNAL_SERVICE';

    const vault: EntityVault = {
      tokenToName: new Map<string, string>(),
      tokenToRoute: new Map<string, { route: string; title?: string }>(),
    };

    const [
      expiringResult,
      invoiceStatsResult,
      statusDistResult,
      unpaidInvoicesResult,
      roomsCountResult,
      roomsListResult,
      meterStatsResult,
      violationsCountResult,
      customerViolationsCountResult,
      providerComplaintsCountResult,
      recentViolationsResult,
      draftContractsResult,
      restrictionsResult,
      servicesCountResult,
      activeContractsResult,
    ] = await Promise.allSettled([
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.EXPIRING },
        { providerId },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any>(
        this.billingClient,
        { cmd: ProviderBillingPatterns.INVOICES_DASHBOARD_STATS },
        { providerId },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any>(
        this.contractClient,
        { cmd: ProviderContractPatterns.STATUS_DISTRIBUTION },
        { providerId },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any>(
        this.billingClient,
        { cmd: ProviderBillingPatterns.INVOICES_FIND },
        { providerId, query: { status: 'UNPAID', limit: 5 } },
        this.snapshotRpcTimeoutMs,
      ),
      isPropertyManager
        ? this.sendBoundedRpc<number>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_COUNT_BY_PROVIDER },
          { providerId },
          this.snapshotRpcTimeoutMs,
        )
        : Promise.resolve(0),
      isPropertyManager
        ? this.sendBoundedRpc<any[]>(
          this.catalogClient,
          { cmd: CatalogPatterns.ROOMS_FIND_BY_PROVIDER },
          { providerId },
          this.snapshotRpcTimeoutMs,
        )
        : Promise.resolve([]),
      isPropertyManager
        ? this.sendBoundedRpc<any>(
          this.billingClient,
          { cmd: ProviderBillingPatterns.METERS_DASHBOARD_STATS },
          { providerId },
          this.snapshotRpcTimeoutMs,
        )
        : Promise.resolve(null),
      this.sendBoundedRpc<number>(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
        { providerId, status: 'REPORTED', ...(actorId ? { actorId } : {}) },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<number>(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
        { providerId, status: 'REPORTED', type: 'REPORTED_BY_ME', ...(actorId ? { actorId } : {}) },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<number>(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
        { providerId, status: 'REPORTED', type: 'REPORTED_AGAINST_ME', ...(actorId ? { actorId } : {}) },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.VIOLATIONS_SEARCH },
        { providerId, query: '', limit: 10, ...(actorId ? { actorId } : {}) },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.FIND },
        { providerId, status: 'DRAFT', limit: 10 },
        this.snapshotRpcTimeoutMs,
      ),
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.RESTRICTIONS_FIND },
        { providerId, status: 'ACTIVE' },
        this.snapshotRpcTimeoutMs,
      ),
      !isPropertyManager
        ? this.sendBoundedRpc<any>(
          this.catalogClient,
          { cmd: CatalogPatterns.SERVICES_FIND },
          { providerId, limit: 1 },
          this.snapshotRpcTimeoutMs,
        )
        : Promise.resolve(null),
      this.sendBoundedRpc<any[]>(
        this.contractClient,
        { cmd: ProviderContractPatterns.FIND },
        { providerId, status: 'ACTIVE', limit: 15 },
        this.snapshotRpcTimeoutMs,
      ),
    ]);

    const snapshot: Record<string, unknown> = {
      providerWorkspaceType: providerType || 'UNKNOWN',
    };

    // 1. Contracts & Signing Summary
    if (statusDistResult.status === 'fulfilled' && statusDistResult.value) {
      const dist = statusDistResult.value;
      const activeCount = Number(dist.ACTIVE || 0);
      const pendingSignatureCount = Number(dist.PENDING_SIGNATURE || 0);
      const pendingPaymentCount = Number(dist.PENDING_PAYMENT || 0);
      const draftCount = Number(dist.DRAFT || 0);
      const expiredCount = Number(dist.EXPIRED || 0);
      const terminatedCount = Number(dist.TERMINATED || 0);
      const cancelledCount = Number(dist.CANCELLED || 0);
      const totalContractsCount = Number(
        dist.totalCount ||
        activeCount +
        pendingSignatureCount +
        pendingPaymentCount +
        draftCount +
        expiredCount +
        terminatedCount +
        cancelledCount,
      );
      snapshot.contractsSummary = {
        totalContractsCount,
        activeCount,
        requestedCount: draftCount,
        pendingSignatureCount,
        pendingPaymentCount,
        expiredCount,
        terminatedCount,
        cancelledCount,
        guidance: {
          answeringRule:
            'Khi hỏi về khách hàng yêu cầu hợp đồng mới hoặc hợp đồng chờ xử lý -> chỉ trả lời các hợp đồng DRAFT (requestedContracts).',
        },
      };
      snapshot.contractStatusDistribution = dist;
    }

    // Requested Contracts Samples (DRAFT - Khách hàng yêu cầu hợp đồng mới chờ xử lý)
    if (draftContractsResult.status === 'fulfilled') {
      const val: any = draftContractsResult.value;
      const draftList = Array.isArray(val) ? val : val?.data || [];
      const draftCustIds = draftList.map((c: any) => c.customerId).filter(Boolean);
      const draftCustNames = await this.resolveCustomerNames(draftCustIds, 2000);

      snapshot.requestedContracts = draftList.slice(0, 10).map((c: any, idx: number) => {
        const tenantToken = `[[TENANT_REQ_${idx + 1}]]`;
        const routeToken = `[[ROUTE_REQ_${idx + 1}]]`;
        const realCustomerName =
          c.customerName || c.customer?.name || draftCustNames.get(c.customerId) || c.tenantName;
        const realRoute = c.id ? `/provider/contracts/${c.id}` : `/provider/contracts?status=DRAFT`;

        if (realCustomerName) {
          vault.tokenToName.set(tenantToken, realCustomerName);
        }
        vault.tokenToRoute.set(routeToken, {
          route: realRoute,
          title: `Yêu cầu hợp đồng ${c.contractNumber || c.code || ''}`.trim() || 'Xử lý yêu cầu',
        });

        const serviceNames = Array.isArray(c.services)
          ? c.services
            .map((s: any) => s.serviceName || s.name || s.service?.name)
            .filter(Boolean)
          : [];

        return {
          code: c.contractNumber || c.code || String(c.id).slice(0, 8),
          status: 'DRAFT',
          statusLabel: 'Yêu cầu mới / Chờ xử lý',
          isEffective: false,
          isPendingRequest: true,
          ...(realCustomerName ? { tenantRef: tenantToken } : {}),
          targetRouteToken: routeToken,
          room: c.roomName || c.room?.roomNumber || undefined,
          services: serviceNames.length > 0 ? serviceNames : undefined,
          createdAt: c.createdAt ? new Date(c.createdAt).toLocaleDateString('vi-VN') : null,
        };
      });
    }

    // 2. Expiring Contracts Samples (Pseudonymized into Vault)
    if (expiringResult.status === 'fulfilled' && Array.isArray(expiringResult.value)) {
      snapshot.expiringContracts = expiringResult.value.slice(0, 10).map((c: any, idx: number) => {
        const tenantToken = `[[TENANT_${idx + 1}]]`;
        const routeToken = `[[ROUTE_CTR_${idx + 1}]]`;
        const realCustomerName =
          c.customerName || c.customer?.name || c.tenantName;
        const realRoute = c.id ? `/provider/contracts/${c.id}` : `/provider/contracts`;

        if (realCustomerName) {
          vault.tokenToName.set(tenantToken, realCustomerName);
        }
        vault.tokenToRoute.set(routeToken, {
          route: realRoute,
          title: `Hợp đồng ${c.contractNumber || c.code || ''}`.trim() || 'Xem hợp đồng',
        });

        return {
          code: c.contractNumber || c.code || String(c.id).slice(0, 8),
          ...(realCustomerName ? { tenantRef: tenantToken } : {}),
          targetRouteToken: routeToken,
          endDate: c.endDate ? new Date(c.endDate).toLocaleDateString('vi-VN') : null,
        };
      });
    }

    // 3. Occupancy Summary (Property Manager — đồng bộ logic ACTIVE hierarchy & loại RESERVED/MAINTENANCE/INACTIVE)
    if (isPropertyManager && roomsCountResult.status === 'fulfilled') {
      const totalRoomsFallback = Number(roomsCountResult.value || 0);
      const activeContractsFallback =
        statusDistResult.status === 'fulfilled' && statusDistResult.value
          ? Number(statusDistResult.value.ACTIVE || 0)
          : 0;
      const catalogRooms =
        roomsListResult.status === 'fulfilled' && Array.isArray(roomsListResult.value)
          ? roomsListResult.value
          : null;
      const occupancy = await this.resolveRoomOccupancy(
        providerId,
        catalogRooms,
        totalRoomsFallback,
        activeContractsFallback,
      );

      snapshot.occupancySummary = {
        totalRooms: occupancy.totalRooms,
        occupiedRooms: occupancy.occupiedRooms,
        reservedRooms: occupancy.reservedRooms,
        vacantRooms: occupancy.vacantRooms,
        unavailableRooms: occupancy.unavailableRooms,
        occupancyRatePercent: occupancy.occupancyRate,
      };
    }

    // 4. Financial & Invoices Summary (Pseudonymized into Vault)
    if (invoiceStatsResult.status === 'fulfilled' && invoiceStatsResult.value) {
      const stats = invoiceStatsResult.value;
      snapshot.financialSummary = {
        allTimeRevenueVnd: Number(stats.allTimeRevenue ?? stats.allTimePaidRevenue ?? stats.monthlyRevenue ?? 0),
        allTimePaidRevenueVnd: Number(stats.allTimePaidRevenue ?? stats.monthlyRevenue ?? 0),
        monthlyRevenueVnd: Number(stats.monthlyRevenue || 0),
        unpaidRevenueVnd: Number(stats.unpaidRevenue || 0),
        availableBalanceVnd: Number(stats.availableBalance || 0),
        totalInvoicesCount: Number(stats.totalInvoicesCount || 0),
        paidInvoicesCount: Number(stats.paidInvoicesCount || 0),
        unpaidInvoicesCount: Number(stats.unpaidInvoicesCount || 0),
        guidance: {
          answeringRule:
            'Hỏi về tổng doanh thu từ đầu đến hiện tại / từ trước đến nay / lũy kế -> Dùng allTimeRevenueVnd và allTimePaidRevenueVnd. Chỉ dùng monthlyRevenueVnd khi hỏi về doanh thu tháng này.',
        },
      };
    }

    if (unpaidInvoicesResult.status === 'fulfilled') {
      const unpaidList = Array.isArray(unpaidInvoicesResult.value)
        ? unpaidInvoicesResult.value
        : unpaidInvoicesResult.value?.data || [];
      const invCustomerIds = unpaidList.map((inv: any) => inv.customerId).filter(Boolean);
      const invCustomerNames = await this.resolveCustomerNames(invCustomerIds, 2000);

      snapshot.unpaidInvoices = unpaidList.slice(0, 5).map((inv: any, idx: number) => {
        const invRouteToken = `[[ROUTE_INV_${idx + 1}]]`;
        const realRoute = inv.id
          ? `/provider/billing?search=${encodeURIComponent(inv.invoiceNumber || inv.id)}`
          : `/provider/billing?status=UNPAID`;
        vault.tokenToRoute.set(invRouteToken, {
          route: realRoute,
          title: `Hóa đơn ${inv.invoiceNumber || ''}`.trim() || 'Xem hóa đơn',
        });
        const realCustomerName =
          inv.customerName || inv.customer?.name || invCustomerNames.get(inv.customerId);
        if (realCustomerName) {
          const tenantToken = `[[INV_TENANT_${idx + 1}]]`;
          vault.tokenToName.set(tenantToken, realCustomerName);
        }
        return {
          invoiceNumber: inv.invoiceNumber || String(inv.id).slice(0, 8),
          amountVnd: Number(inv.total ?? inv.totalAmount ?? 0),
          status: inv.status || 'UNPAID',
          ...(realCustomerName ? { tenantRef: `[[INV_TENANT_${idx + 1}]]` } : {}),
          targetRouteToken: invRouteToken,
        };
      });
    }

    // Pre-populate Vault with Active Contracts and Tenants so query pseudonymization recognizes all current tenants
    if (activeContractsResult.status === 'fulfilled') {
      const val: any = activeContractsResult.value;
      const activeList = Array.isArray(val) ? val : val?.data || [];
      activeList.forEach((c: any, idx: number) => {
        const tenantToken = `[[TENANT_ACT_${idx + 1}]]`;
        const realCustomerName = c.customerName || c.customer?.name || c.tenantName;
        if (realCustomerName) {
          vault.tokenToName.set(tenantToken, realCustomerName);
        }
        if (c.id) {
          const routeToken = `[[ROUTE_CTR_ACT_${idx + 1}]]`;
          vault.tokenToRoute.set(routeToken, {
            route: `/provider/contracts/${c.id}`,
            title: `Hợp đồng ${c.contractNumber || c.code || ''}`.trim() || 'Xem hợp đồng',
          });
        }
      });
    }

    // 5. Meter Reading Summary (Property Manager)
    if (isPropertyManager && meterStatsResult.status === 'fulfilled' && meterStatsResult.value) {
      const mStats = meterStatsResult.value;
      const totalMeters = Number(mStats.totalMeters || 0);
      const recordedMeters = Number(mStats.recordedMeters || 0);
      const unrecordedMeters = Math.max(0, totalMeters - recordedMeters);
      snapshot.meterReadingSummary = {
        totalMeters,
        recordedMeters,
        unrecordedMeters,
        isPeriodComplete: totalMeters > 0 && unrecordedMeters === 0,
      };
    }

    // 6. Violations & Disputes Summary (Fact snapshot)
    const totalViolationsCount =
      violationsCountResult.status === 'fulfilled'
        ? Number(violationsCountResult.value || 0)
        : 0;
    const customerViolationsCount =
      customerViolationsCountResult.status === 'fulfilled'
        ? Number(customerViolationsCountResult.value || 0)
        : 0;
    const providerComplaintsCount =
      providerComplaintsCountResult.status === 'fulfilled'
        ? Number(providerComplaintsCountResult.value || 0)
        : Math.max(0, totalViolationsCount - customerViolationsCount);

    const customerViolationsSamples: any[] = [];
    const providerComplaintsSamples: any[] = [];

    if (recentViolationsResult.status === 'fulfilled' && Array.isArray(recentViolationsResult.value)) {
      const rawViolList = recentViolationsResult.value;
      const violCustIds = rawViolList
        .map((v: any) => v.contract?.customerId || v.customerId)
        .filter(Boolean);
      const violCustNames = await this.resolveCustomerNames(violCustIds, 2000);

      rawViolList.forEach((v: any, idx: number) => {
        const tenantToken = `[[TENANT_VIOL_${idx + 1}]]`;
        const routeToken = `[[ROUTE_VIOL_${idx + 1}]]`;
        const custId = v.contract?.customerId || v.customerId;
        const realCustName =
          v.customerName ||
          violCustNames.get(custId) ||
          `Khách hàng #${idx + 1}`;
        const contractCode = v.contract?.contractNumber || '';

        vault.tokenToRoute.set(routeToken, {
          route: '/provider/violations?status=REPORTED',
          title: `Vi phạm${contractCode ? ' HĐ ' + contractCode : ''}`.trim(),
        });
        vault.tokenToName.set(tenantToken, realCustName);

        const isCustomer = classifyViolationDirection(v, actorId);
        const ruleName = v.violationRule?.name || 'Vi phạm hợp đồng';
        const cleanDesc = (v.description || ruleName).split(/\.\s+(?:Căn cứ|Hệ thống)/i)[0].trim();

        const item = {
          tenantRef: tenantToken,
          contractNumber: contractCode || undefined,
          ruleName,
          description: tokenizePiiWithVault(cleanDesc, vault),
          status: v.status || 'REPORTED',
          targetRouteToken: routeToken,
        };

        if (isCustomer) {
          customerViolationsSamples.push(item);
        } else {
          providerComplaintsSamples.push(item);
        }
      });
    }

    snapshot.violationsSummary = {
      reportedCount: totalViolationsCount,
      totalRecordedCount: totalViolationsCount,
      customerViolationsCount,
      providerComplaintsCount,
      customerViolationsSamples,
      providerComplaintsSamples,
      note: 'customerViolations là vi phạm do khách hàng gây ra; providerComplaints là khiếu nại của khách nhắm vào Bạn.',
      guidance: {
        distinction:
          'customerViolationsCount là số vi phạm của khách. providerComplaintsCount là số khiếu nại/báo cáo từ khách nhắm vào Bạn.',
        answeringRule:
          'Hỏi "khách hàng nào vi phạm" -> chỉ trả lời các khách vi phạm (customerViolationsSamples). Hỏi "Tôi đang bị bao nhiêu báo cáo/khiếu nại" -> "Tôi" là Bạn, chỉ trả lời các khiếu nại nhắm vào Bạn (providerComplaintsSamples).',
      },
    };

    // 7. Customers Blacklist / Restrictions Summary
    if (restrictionsResult.status === 'fulfilled') {
      const restrictionList = Array.isArray(restrictionsResult.value)
        ? restrictionsResult.value
        : [];
      snapshot.customerRestrictionsSummary = {
        activeBlacklistedCount: restrictionList.length,
      };
      restrictionList.forEach((r: any, idx: number) => {
        const tenantToken = `[[TENANT_REST_CACHE_${idx + 1}]]`;
        const realName = r.customerName || r.customer?.name;
        if (realName) {
          vault.tokenToName.set(tenantToken, realName);
        }
      });
    }

    // 8. Services Summary (External Service)
    if (!isPropertyManager && servicesCountResult.status === 'fulfilled' && servicesCountResult.value) {
      const svcData = servicesCountResult.value;
      const totalServices = typeof svcData.total === 'number'
        ? svcData.total
        : Array.isArray(svcData.data)
          ? svcData.data.length
          : Array.isArray(svcData)
            ? svcData.length
            : 0;
      snapshot.servicesSummary = {
        activeServicesCount: totalServices,
      };
    }

    if (statusDistResult.status === 'fulfilled' && statusDistResult.value) {
      snapshot.contractStatusDistribution = statusDistResult.value;
    }

    const sanitizedMatches = fastResults
      .filter((r) => r.type !== 'CUSTOMER')
      .slice(0, 4)
      .map((r, idx) => {
        const itemRouteToken = `[[ROUTE_MATCH_${idx + 1}]]`;
        vault.tokenToRoute.set(itemRouteToken, {
          route: r.route,
          title: r.title,
        });
        const safeSummary = vault
          ? tokenizePiiWithVault(r.subtitle || '', vault)
          : this.scrubPiiFromText(r.subtitle || '');
        return {
          type: r.type,
          id: r.id,
          statusSummary: safeSummary,
          targetRouteToken: itemRouteToken,
        };
      });
    if (sanitizedMatches.length > 0) {
      snapshot.matchedReferences = sanitizedMatches;
    }

    // Register all matching customers from fastResults into Vault so their names are pseudonymized in user query
    fastResults.forEach((r, idx) => {
      if (r.type === 'CUSTOMER' && r.title && r.title !== 'Khách thuê') {
        const custName = r.title.trim();
        const matchToken = `[[TENANT_MATCH_${idx + 1}]]`;
        vault.tokenToName.set(matchToken, custName);
        vault.tokenToRoute.set(`[[ROUTE_CUST_${idx + 1}]]`, {
          route: r.route,
          title: `Khách hàng ${custName}`,
        });
        if (r.subtitle) {
          tokenizePiiWithVault(r.subtitle, vault);
        }
      }
    });

    return {
      boundedContextJson: JSON.stringify(snapshot),
      vault,
    };
  }

  private getAllowedRoutes(providerType?: ProviderWorkspaceType): string[] {
    if (providerType === 'EXTERNAL_SERVICE') {
      return COMMON_ALLOWED_ROUTES;
    }
    return [...COMMON_ALLOWED_ROUTES, ...PROPERTY_ONLY_ROUTES];
  }

  /**
   * Call Gemini with Primary and Failover
   */
  private async callGeminiWithFailover(
    query: string,
    contextFactsJson: string,
    fastResults: FastResultItem[],
    providerType?: ProviderWorkspaceType,
    vault?: EntityVault,
    providerId?: string,
    actorId?: string,
  ): Promise<{ result?: AiSummaryResult; model?: string; skipCircuitPenalty?: boolean } | null> {
    const models = [...new Set([this.primaryModel, this.failoverModel].filter(Boolean))];
    let onlyClientPromptErrors = true;
    const deadline = Date.now() + this.overallAiTimeoutMs;

    for (const model of models) {
      if (Date.now() >= deadline) {
        this.logger.warn(
          `Overall AI search deadline (${this.overallAiTimeoutMs}ms) reached. Skipping remaining model: ${model}`,
        );
        break;
      }
      try {
        const result = await this.invokeGeminiModel(
          model,
          query,
          contextFactsJson,
          fastResults,
          providerType,
          vault,
          providerId,
          actorId,
        );
        if (result) return { result, model };
        onlyClientPromptErrors = false;
      } catch (err: any) {
        const status = err?.response?.status;
        const errData = err?.response?.data;
        this.logger.warn(
          `Model ${model} failed${status ? ` (HTTP ${status})` : ''}: ${err.message}${errData ? ` - Details: ${JSON.stringify(errData)}` : ''
          }`,
        );

        if (status === 401 || status === 403) {
          return { skipCircuitPenalty: false };
        }
        if (status !== 400) {
          onlyClientPromptErrors = false;
        }
      }
    }

    return { skipCircuitPenalty: onlyClientPromptErrors };
  }

  /**
   * Automatically recognizes known customer names in the user query (both accented and unaccented)
   * and replaces them with reversible entity tokens ([[TENANT_...]]) before sending to the LLM.
   */
  private pseudonymizeQueryWithVault(
    query: string,
    vault: EntityVault,
  ): string {
    if (!vault || vault.tokenToName.size === 0) return query;

    // Collect distinct real names (length >= 3 to avoid false matches on short syllables)
    const nameToToken = new Map<string, string>();
    for (const [token, realName] of vault.tokenToName.entries()) {
      if (
        token.startsWith('[[') &&
        realName &&
        typeof realName === 'string' &&
        realName.trim().length >= 3 &&
        !realName.startsWith('Khách #') &&
        !realName.startsWith('Khách hàng #')
      ) {
        nameToToken.set(realName.trim(), token);
      }
    }

    // Sort by name length descending so full names are matched before sub-names
    const sortedNames = Array.from(nameToToken.keys()).sort(
      (a, b) => b.length - a.length,
    );

    let result = query;
    for (const realName of sortedNames) {
      const token = nameToToken.get(realName)!;

      // 1. Direct case-insensitive match (e.g. "nguyễn văn an" or "Nguyễn Văn An")
      const escaped = realName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const directRegex = new RegExp(escaped, 'gi');
      if (directRegex.test(result)) {
        result = result.replace(directRegex, token);
        continue;
      }

      // 2. Accent-insensitive match (e.g. user typed "nguyen van an" while realName is "Nguyễn Văn An")
      const normQuery = normalizeVietnamese(result);
      const normName = normalizeVietnamese(realName);
      if (normName.length >= 3 && normQuery.includes(normName)) {
        const matchIdx = normQuery.indexOf(normName);
        if (matchIdx !== -1) {
          const isWordStart = matchIdx === 0 || /\s/.test(normQuery[matchIdx - 1]);
          const matchEnd = matchIdx + normName.length;
          const isWordEnd = matchEnd === normQuery.length || /\s/.test(normQuery[matchEnd]);
          if (isWordStart && isWordEnd) {
            result = result.slice(0, matchIdx) + token + result.slice(matchEnd);
            continue;
          }
        }
      }

      // 3. Sub-name or dropped first character match (e.g. "õ Thị Bích Thảo" vs "Võ Thị Bích Thảo")
      if (normName.length >= 4 && normQuery.includes(normName.slice(1))) {
        const sliced = realName.slice(1);
        const escapedSlice = sliced.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const sliceRegex = new RegExp(escapedSlice, 'gi');
        if (sliceRegex.test(result)) {
          result = result.replace(sliceRegex, token);
          continue;
        }
      }
    }

    return result;
  }

  /**
   * Execute single Gemini model call with header API key and strict prompt isolation
   */
  private async invokeGeminiModel(
    model: string,
    query: string,
    contextFactsJson: string,
    fastResults: FastResultItem[],
    providerType?: ProviderWorkspaceType,
    vault?: EntityVault,
    providerId?: string,
    actorId?: string,
  ): Promise<AiSummaryResult | null> {
    const url = `${this.baseUrl}/${model}:generateContent`;
    const rawCleanQuery = query.slice(0, 200).replace(/[\r\n\t<>]+/g, ' ').trim();
    // 1. Tokenize all PII (phones, emails, citizen IDs, bank accounts, tax IDs) into the reversible vault
    const piiTokenizedQuery = vault
      ? tokenizePiiWithVault(rawCleanQuery, vault)
      : this.scrubPiiFromText(rawCleanQuery);
    // 2. Automatically detect and pseudonymize known customer names into entity tokens
    const sanitizedQuery = vault
      ? this.pseudonymizeQueryWithVault(piiTokenizedQuery, vault)
      : piiTokenizedQuery;
    const allowedRoutes = this.getAllowedRoutes(providerType);

    const systemInstruction = buildSearchAgentSystemInstruction(
      allowedRoutes,
      providerType,
    );

    const userPrompt = `<PROVIDER_FACTS_JSON>
${contextFactsJson}
</PROVIDER_FACTS_JSON>

<USER_QUERY>
${sanitizedQuery}
</USER_QUERY>`;

    const requestBody: any = {
      system_instruction: {
        parts: [{ text: systemInstruction }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      tools: SEARCH_AGENT_TOOLS,
      tool_config: TOOL_CONFIG_FORCED_ANY,
      generationConfig: {
        maxOutputTokens: 2048,
        temperature: 0.1,
      },
    };

    this.logger.log(`[AI Search] Model ${model} Turn 1 request started for: "${sanitizedQuery}"`);

    const response = await this.httpClient.post(url, requestBody, {
      headers: {
        'x-goog-api-key': this.apiKey,
      },
    });

    let firstCandidate = response.data?.candidates?.[0]?.content?.parts;
    if (!firstCandidate || firstCandidate.length === 0) {
      this.logger.warn(`Model ${model} returned empty candidates. Raw candidates: ${JSON.stringify(response.data?.candidates)}`);
      return null;
    }

    let currentCandidate = firstCandidate;
    let targetPart: any;
    let toolTurnCount = 0;
    const MAX_TOOL_TURNS = 2; // Supports Turn 1 tool call + Turn 2 chained tool call if needed

    while (toolTurnCount < MAX_TOOL_TURNS) {
      const functionCallParts = currentCandidate.filter((p: any) => p.functionCall);
      if (functionCallParts.length === 0) {
        // Model produced text response without calling more tools
        targetPart =
          currentCandidate.find((p: any) => p.text && !p.thought) ||
          currentCandidate.find((p: any) => p.text) ||
          currentCandidate[0];
        break;
      }

      toolTurnCount++;
      this.logger.log(
        `[AI Search] Model ${model} requested ${functionCallParts.length} tool call(s) in Turn ${toolTurnCount}`,
      );

      // Execute all tool calls in parallel (Bounded, Zero-Trust Server Execution)
      const toolResponses = await Promise.all(
        functionCallParts.map(async (part: any) => {
          const fnName = part.functionCall.name;
          const fnArgs = part.functionCall.args || {};
          this.logger.log(
            `[AI Search] Executing tool ${fnName} | domain: ${fnArgs?.domain} | queryType: ${fnArgs?.queryType} | keyword: "${fnArgs?.keyword || ''}"`,
          );

          const toolResult = await this.executeFunctionCall(
            fnName,
            fnArgs,
            providerId || '',
            vault,
            providerType,
            rawCleanQuery,
            actorId,
          );

          this.logger.log(
            `[AI Search] Tool result for ${fnName} (${fnArgs?.domain}): ${JSON.stringify(toolResult).slice(0, 300)}...`,
          );

          return {
            functionResponse: {
              name: fnName,
              response: toolResult,
              ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
            },
          };
        }),
      );

      // Preserve turn history in Gemini REST API format
      requestBody.contents.push({
        role: 'model',
        parts: currentCandidate,
      });
      requestBody.contents.push({
        role: 'user', // Official Google Gemini REST API standard for functionResponse
        parts: toolResponses,
      });

      // Prepare configuration for next turn:
      // If we haven't reached MAX_TOOL_TURNS, allow the model to choose AUTO (can call another tool or output answer)
      if (toolTurnCount < MAX_TOOL_TURNS) {
        requestBody.tool_config = {
          function_calling_config: {
            mode: 'AUTO',
          },
        };
      } else {
        // On the final turn, force mode=NONE and enforce structured JSON synthesis
        requestBody.tool_config = TOOL_CONFIG_FORCED_NONE;
        requestBody.generationConfig = {
          maxOutputTokens: 2048,
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              answer: {
                type: 'STRING',
                description: 'Nội dung tóm tắt đầy đủ tất cả các vế câu hỏi bằng tiếng Việt',
              },
              actionIntent: {
                type: 'OBJECT',
                properties: {
                  title: { type: 'STRING', description: 'Tên nút hành động' },
                  targetRoute: {
                    type: 'STRING',
                    description: 'Đường dẫn điều hướng hợp lệ hoặc token route',
                  },
                },
                required: ['title', 'targetRoute'],
              },
            },
            required: ['answer', 'actionIntent'],
          },
        };
      }

      // Accurately count Turn outgoing HTTP call in rate limiter
      await this.geminiProvider?.recordAdditionalRpmCall?.();

      const nextResponse = await this.httpClient.post(url, requestBody, {
        headers: {
          'x-goog-api-key': this.apiKey,
        },
      });

      currentCandidate = nextResponse.data?.candidates?.[0]?.content?.parts || [];
      if (!currentCandidate || currentCandidate.length === 0) {
        this.logger.warn(`Model ${model} Turn ${toolTurnCount + 1} returned empty candidates.`);
        return null;
      }
    }

    if (!targetPart) {
      targetPart =
        currentCandidate.find((p: any) => p.text && !p.thought) ||
        currentCandidate.find((p: any) => p.text) ||
        currentCandidate[0];
    }

    let rawText = targetPart?.text || '';
    if (!rawText || !rawText.includes('{')) {
      const altPart = (firstCandidate || []).concat(targetPart ? [targetPart] : []).find(
        (p: any) => p.text && p.text.includes('{'),
      );
      if (altPart?.text) {
        rawText = altPart.text;
      }
    }
    if (!rawText) {
      this.logger.warn(`Model ${model} produced no text in candidate parts: ${JSON.stringify(targetPart)}`);
      return null;
    }

    try {
      let jsonCandidate = rawText.trim();
      const fenceMatch = jsonCandidate.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
      if (fenceMatch) {
        jsonCandidate = fenceMatch[1].trim();
      } else {
        const braceMatch = jsonCandidate.match(/\{[\s\S]*\}/);
        if (braceMatch) {
          jsonCandidate = braceMatch[0].trim();
        }
      }
      const parsed = JSON.parse(jsonCandidate);

      if (typeof parsed?.answer !== 'string' || !parsed.answer.trim()) {
        this.logger.warn(`Model ${model} response parsed JSON missing valid answer string: ${jsonCandidate}`);
        return null;
      }

      const answer = parsed.answer.trim().slice(0, MAX_AI_ANSWER_LENGTH);
      const candidateRoute =
        typeof parsed.actionIntent?.targetRoute === 'string'
          ? parsed.actionIntent.targetRoute.trim()
          : '';

      const allowedEntityRoutes = fastResults
        .filter((r) => r.type === 'CONTRACT' || r.type === 'PROPERTY' || r.type === 'ROOM')
        .map((r) => r.route);

      const vaultTokens = vault ? Array.from(vault.tokenToRoute.keys()) : [];
      const vaultRoutes = vault
        ? Array.from(vault.tokenToRoute.values()).map((v) => v.route)
        : [];

      const isAllowedRoute =
        allowedRoutes.includes(candidateRoute) ||
        allowedEntityRoutes.includes(candidateRoute) ||
        vaultTokens.includes(candidateRoute) ||
        vaultRoutes.includes(candidateRoute);

      const targetRoute = isAllowedRoute ? candidateRoute : '/provider/dashboard';

      const preliminaryResult: AiSummaryResult = {
        isAiTriggered: true,
        answer,
        actionIntent: {
          title:
            typeof parsed.actionIntent?.title === 'string' &&
              parsed.actionIntent.title.trim()
              ? parsed.actionIntent.title.trim().slice(0, MAX_AI_ACTION_TITLE_LENGTH)
              : 'Xem chi tiết',
          targetRoute,
        },
      };

      const finalResult = this.deTokenizeResponse(preliminaryResult, vault);
      this.logger.log(`[AI Search] Synthesized final answer: "${finalResult.answer}" | action: "${finalResult.actionIntent?.title}" -> "${finalResult.actionIntent?.targetRoute}"`);
      return finalResult;
    } catch (err: any) {
      this.logger.warn(`Model ${model} Turn 2 JSON parse failed: ${err?.message || err}. Raw text: ${rawText.slice(0, 200)}`);
      return null;
    }
  }

  /**
   * Redacts sensitive personal identifiers (phone numbers, emails, citizen IDs) from any text
   */
  private scrubPiiFromText(text: string): string {
    if (!text || typeof text !== 'string') return '';
    return text
      .replace(/(?:\+84|\b84|\b0)[35789]\d{8}\b/g, '[SĐT ĐÃ ẨN]')
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[EMAIL ĐÃ ẨN]')
      .replace(/\b(?:\d{9}|\d{12})\b/g, '[CCCD ĐÃ ẨN]');
  }

  /**
   * Execute on-demand search tools called by Gemini with strict server-side scoping and PII pseudonymization
   */
  private async executeFunctionCall(
    functionName: string,
    args: Record<string, any>,
    providerId: string,
    vault?: EntityVault,
    providerType?: ProviderWorkspaceType,
    userQuery?: string,
    actorId?: string,
  ): Promise<Record<string, any>> {
    try {
      // 1. Atomic Tool: Customer Active Services & Contracts
      if (functionName === 'get_customer_active_services') {
        const contractsRes = await this.executeFunctionCall(
          'query_provider_data',
          {
            domain: 'CONTRACTS',
            queryType: 'SEARCH',
            keyword: args?.customerKeyword || args?.keyword,
          },
          providerId,
          vault,
          providerType,
          userQuery,
          actorId,
        );
        if (contractsRes?.isServiceUnavailable) {
          return contractsRes;
        }
        const contracts = Array.isArray(contractsRes?.items) ? contractsRes.items : [];
        const allServices = Array.from(
          new Set(contracts.flatMap((c: any) => (Array.isArray(c.services) ? c.services : []))),
        );
        const firstContract = contracts[0];
        return {
          tool: 'get_customer_active_services',
          foundContractsCount: contracts.length,
          verifiedStatus:
            contracts.length > 0 ? 'DANG_CO_HOP_DONG' : 'KHONG_CO_HOP_DONG_HOAT_DONG',
          activeServices: allServices,
          contracts,
          contractNumber: firstContract?.contractNumber,
          room: firstContract?.room,
          targetRouteToken: firstContract?.targetRouteToken || '/provider/contracts',
          summary:
            contracts.length > 0
              ? `Khách hàng đang có ${contracts.length} hợp đồng. Dịch vụ: ${allServices.join(', ') || 'Thuê phòng'}${firstContract?.room ? ` (phòng ${firstContract.room})` : ''}.`
              : 'Khách hàng hiện không có hợp đồng nào đang hoạt động trên hệ thống.',
          guidance: {
            businessRules: [
              'Khách hàng có hợp đồng đang ACTIVE là đang sử dụng dịch vụ hoặc thuê phòng hợp lệ.',
              'Hợp đồng DRAFT là mới gửi yêu cầu, CHƯA PHẢI là dịch vụ đang hoạt động.',
            ],
            answeringRules: [
              'Nếu có hợp đồng ACTIVE: Nêu rõ tên dịch vụ hoặc số phòng khách đang dùng.',
              'Nếu không có hợp đồng ACTIVE: Trả lời rõ ràng khách hàng hiện không có hợp đồng nào đang hoạt động.',
            ],
          },
        };
      }

      // 2. Atomic Tool: Customer Violations & Disputes
      if (functionName === 'get_customer_violations_and_disputes') {
        const violRes = await this.executeFunctionCall(
          'query_provider_data',
          {
            domain: 'VIOLATIONS_DISPUTES',
            queryType: 'SEARCH',
            keyword: args?.customerKeyword || args?.keyword,
          },
          providerId,
          vault,
          providerType,
          userQuery,
          actorId,
        );
        if (violRes?.isServiceUnavailable) {
          return violRes;
        }
        const allItems = Array.isArray(violRes?.items) ? violRes.items : [];
        const customerViolations = allItems.filter(
          (i: any) => i.violatorParty === 'CUSTOMER' || i.direction === 'CUSTOMER_VIOLATION',
        );
        const providerComplaints = allItems.filter(
          (i: any) => i.violatorParty === 'PROVIDER' || i.direction === 'COMPLAINT_AGAINST_PROVIDER',
        );

        const hasCustomerViolations = customerViolations.length > 0;
        let summary = '';
        if (!hasCustomerViolations && providerComplaints.length === 0) {
          summary = 'Khách hàng hoàn toàn không có ghi nhận vi phạm hay khiếu nại nào trên hệ thống.';
        } else if (!hasCustomerViolations && providerComplaints.length > 0) {
          summary = `Khách hàng không vi phạm quy định nào. Tuy nhiên khách hàng có gửi ${providerComplaints.length} phản ánh/khiếu nại về phía bạn: ${providerComplaints.map((c: any) => c.ruleName || c.description).join('; ')}.`;
        } else {
          summary = `Khách hàng có ${customerViolations.length} vi phạm quy định: ${customerViolations.map((v: any) => v.ruleName || v.description).join('; ')}.${providerComplaints.length > 0 ? ` Ngoài ra khách có gửi ${providerComplaints.length} khiếu nại.` : ''}`;
        }

        return {
          tool: 'get_customer_violations_and_disputes',
          hasViolations: hasCustomerViolations,
          violationsCount: customerViolations.length,
          customerViolations,
          complaintsAgainstProviderCount: providerComplaints.length,
          complaintsAgainstProvider: providerComplaints,
          verifiedStatus:
            !hasCustomerViolations ? 'HOAN_TOAN_KHONG_CO_VI_PHAM' : 'CO_GHI_NHAN_VI_PHAM',
          items: customerViolations,
          summary,
          guidance: {
            distinction:
              'customerViolations là vi phạm do khách hàng gây ra. complaintsAgainstProvider là khiếu nại của khách nhắm vào Bạn.',
            answeringRules: [
              'Khi trả lời về việc khách có vi phạm hay không: Chỉ căn cứ vào customerViolations (customerViolationsCount).',
              'Nếu customerViolationsCount = 0: Trả lời khách hàng không có vi phạm quy định nào. Tuyệt đối không tính khiếu nại của khách nhắm vào Bạn thành vi phạm của khách.',
            ],
          },
        };
      }

      // 3. Atomic Tool: Customer Billing Status
      if (functionName === 'get_customer_billing_status') {
        const billRes = await this.executeFunctionCall(
          'query_provider_data',
          {
            domain: 'BILLING_INVOICES',
            queryType: 'SEARCH',
            keyword: args?.customerKeyword || args?.keyword,
          },
          providerId,
          vault,
          providerType,
          userQuery,
          actorId,
        );
        if (billRes?.isServiceUnavailable) {
          return billRes;
        }
        const invoices = Array.isArray(billRes?.items) ? billRes.items : [];
        const unpaidInvoices = invoices.filter(
          (i: any) => i.status === 'UNPAID' || i.status === 'OVERDUE',
        );
        const paidInvoices = invoices.filter((i: any) => i.status === 'PAID');
        const totalDebt = unpaidInvoices.reduce((sum, i) => sum + Number(i.amountVnd || 0), 0);

        let summary = '';
        if (unpaidInvoices.length === 0) {
          summary =
            paidInvoices.length > 0
              ? `Khách hàng không còn nợ tiền (đã thanh toán đủ ${paidInvoices.length} hóa đơn).`
              : 'Khách hàng không còn hóa đơn nào chưa thanh toán.';
        } else {
          summary = `Khách hàng còn nợ ${unpaidInvoices.length} hóa đơn với tổng số tiền ${totalDebt.toLocaleString('vi-VN')} đ: ${unpaidInvoices.map((i: any) => `hóa đơn ${i.invoiceNumber} (${Number(i.amountVnd).toLocaleString('vi-VN')} đ)`).join(', ')}.`;
        }

        return {
          tool: 'get_customer_billing_status',
          unpaidInvoicesCount: unpaidInvoices.length,
          totalDebtVnd: totalDebt,
          paidInvoicesCount: paidInvoices.length,
          verifiedStatus: unpaidInvoices.length === 0 ? 'KHONG_NO_TIEN' : 'CON_HOA_DON_CHUA_TRA',
          items: unpaidInvoices.length > 0 ? unpaidInvoices : invoices,
          summary,
          guidance: {
            answeringRules: [
              'Nếu unpaidInvoicesCount === 0: Khách hàng không còn nợ tiền (đã thanh toán đủ các hóa đơn).',
              'Nếu unpaidInvoicesCount > 0: Khách hàng còn nợ totalDebtVnd theo danh sách các hóa đơn chưa thanh toán.',
            ],
          },
        };
      }

      // 4. Atomic Tool: Room & Property Status
      if (functionName === 'get_room_and_property_status') {
        const roomRes = await this.executeFunctionCall(
          'query_provider_data',
          {
            domain: 'PROPERTIES_ROOMS',
            queryType: 'SEARCH',
            keyword: args?.roomNumber || args?.keyword,
          },
          providerId,
          vault,
          providerType,
          userQuery,
          actorId,
        );
        if (roomRes?.isServiceUnavailable) {
          return roomRes;
        }
        return roomRes;
      }

      // 5. Universal Domain Query Tool (Universal Operational Gateway)
      if (functionName === 'query_provider_data') {
        const domain = String(args?.domain || '').toUpperCase().trim();
        const queryType = String(args?.queryType || 'SEARCH').toUpperCase().trim();
        const rawKeyword = String(args?.keyword || '')
          .slice(0, 100)
          .replace(/[\r\n\t<>]+/g, ' ')
          .trim();
        const effectiveQuery = [rawKeyword, userQuery].filter(Boolean).join(' ');
        // Resolve entity tokens back to real values for internal microservice query
        let resolvedKeyword = rawKeyword;
        if (vault) {
          // Sort tokens length descending to avoid substring collision (e.g. [[PHONE_10]] vs [[PHONE_1]])
          const sortedTokens = Array.from(vault.tokenToName.entries()).sort(
            (a, b) => b[0].length - a[0].length,
          );
          for (const [token, realValue] of sortedTokens) {
            if (token.startsWith('[[') && resolvedKeyword.includes(token)) {
              resolvedKeyword = resolvedKeyword.split(token).join(realValue);
            }
          }
        }
        const keyword = resolvedKeyword;
        // Model-supplied status is untrusted: only forward known enum values to domain services
        const rawStatus =
          typeof args?.filters?.status === 'string'
            ? args.filters.status.slice(0, 30).trim().toUpperCase()
            : '';
        const statusFilter = ALLOWED_TOOL_STATUS_FILTERS.has(rawStatus) ? rawStatus : undefined;

        switch (domain) {
          case 'CONTRACTS': {
            if (queryType === 'STATISTICS') {
              const [statusDistRpc, pendingResRpc] = await Promise.all([
                this.safeBoundedRpc<Record<string, number>>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.STATUS_DISTRIBUTION },
                  { providerId },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<any>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.FIND },
                  { providerId, status: 'PENDING_SIGNATURE', limit: 5 },
                  this.snapshotRpcTimeoutMs,
                ),
              ]);

              if (statusDistRpc.isUnavailable && pendingResRpc.isUnavailable) {
                return this.createServiceUnavailableResponse(
                  'CONTRACTS',
                  'Quản lý hợp đồng (Contract Service)',
                  '/provider/contracts',
                );
              }

              const statusDist = statusDistRpc.data || {};
              const pendingRes = pendingResRpc.data || [];
              const distMap = (statusDist || {}) as Record<string, number>;
              const pendingContracts = (
                Array.isArray(pendingRes) ? pendingRes : pendingRes?.data || []
              ).map((c: any, idx: number) => {
                const tenantToken = `[[TENANT_PND_${idx + 1}]]`;
                const realName =
                  c.customerName || c.customer?.name || c.tenantName || `Khách hàng #${idx + 1}`;
                if (vault) {
                  vault.tokenToName.set(tenantToken, realName);
                }
                return {
                  contractNumber: c.contractNumber || c.code || String(c.id).slice(0, 8),
                  tenantRef: tenantToken,
                  room: c.roomName || c.room?.roomNumber || undefined,
                };
              });

              const pendingCount = Number(distMap.PENDING_SIGNATURE || 0);
              const activeCount = Number(distMap.ACTIVE || 0);
              const expiredCount = Number(distMap.EXPIRED || 0);
              const terminatedCount = Number(distMap.TERMINATED || 0);
              const draftCount = Number(distMap.DRAFT || 0);
              const cancelledCount = Number(distMap.CANCELLED || 0);
              const totalContractsCount =
                activeCount + pendingCount + expiredCount + terminatedCount + draftCount + cancelledCount;

              return {
                domain: 'CONTRACTS',
                statusDistribution: distMap,
                totalContractsCount,
                activeCount,
                pendingSignatureCount: pendingCount,
                expiredCount,
                terminatedCount,
                draftCount,
                cancelledCount,
                pendingSignatureContracts: pendingContracts,
                targetRoute: '/provider/contracts',
                summary: `Tổng cộng có ${totalContractsCount} hợp đồng: ${activeCount} hợp đồng đang hiệu lực, ${pendingCount} hợp đồng chờ ký số${draftCount > 0 ? `, ${draftCount} hợp đồng yêu cầu mới / chờ xử lý` : ''}${pendingContracts.length > 0
                  ? ` (gồm: ${pendingContracts.map((p: any) => `${p.contractNumber} của khách ${p.tenantRef}${p.room ? ` phòng ${p.room}` : ''}`).join(', ')})`
                  : ''
                  }${expiredCount > 0 ? `, ${expiredCount} hợp đồng đã hết hạn` : ''}.`,
                guidance: {
                  statusGlossary: {
                    DRAFT: 'Yêu cầu hợp đồng mới từ khách hàng, chờ Bạn duyệt/xử lý (chưa có hiệu lực)',
                    PENDING_SIGNATURE: 'Hợp đồng đã tạo xong, đang chờ các bên ký số',
                    ACTIVE: 'Hợp đồng đã có hiệu lực chính thức',
                    EXPIRED: 'Hợp đồng đã kết thúc thời hạn',
                    TERMINATED: 'Hợp đồng đã chấm dứt trước hạn',
                    CANCELLED: 'Hợp đồng đã hủy',
                  },
                  answeringRules: [
                    'Khi người dùng hỏi "khách hàng nào yêu cầu hợp đồng" hoặc "hợp đồng chờ xử lý": BẮT BUỘC chỉ trả lời draftCount / draftContracts (trạng thái DRAFT). Đây là các yêu cầu mới chưa có hiệu lực.',
                    'Khi người dùng hỏi hợp đồng đang có hiệu lực: Chỉ tính activeCount (trạng thái ACTIVE).',
                    'Không nhầm lẫn giữa hợp đồng yêu cầu mới (DRAFT), hợp đồng chờ ký (PENDING_SIGNATURE) và hợp đồng đang hiệu lực (ACTIVE).',
                  ],
                },
              };
            }

            let contractsList: any[] = [];
            const isExpiringIntent =
              /(?:sắp hết hạn|sap het han|expiring)/i.test(effectiveQuery) ||
              statusFilter === 'EXPIRING';
            const isDraftIntent =
              /(?:yêu cầu|chờ xử lý|mới yêu cầu|chờ duyệt|draft|ycdv)/i.test(effectiveQuery) ||
              statusFilter === 'DRAFT';
            const isPendingSignatureIntent =
              /(?:chờ ký|chờ ký số|pending_signature)/i.test(effectiveQuery) ||
              statusFilter === 'PENDING_SIGNATURE';
            const isExpiredIntent =
              /(?:đã hết hạn|\bhết hạn|expired)/i.test(effectiveQuery) ||
              statusFilter === 'EXPIRED';
            const isTerminatedIntent =
              /(?:chấm dứt|đã chấm dứt|terminated)/i.test(effectiveQuery) ||
              statusFilter === 'TERMINATED';
            const isCancelledIntent =
              /(?:đã hủy|\bhủy|cancelled)/i.test(effectiveQuery) ||
              statusFilter === 'CANCELLED';
            const isActiveIntent =
              /(?:đang hiệu lực|\bhiệu lực|active)/i.test(effectiveQuery) ||
              statusFilter === 'ACTIVE';

            let contractsRpcResult: { data: any; isUnavailable: boolean };
            if (isExpiringIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any[]>(
                this.contractClient,
                { cmd: ProviderContractPatterns.EXPIRING },
                { providerId },
                this.snapshotRpcTimeoutMs,
              );
            } else if (isDraftIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'DRAFT', limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (isPendingSignatureIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'PENDING_SIGNATURE', limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (isExpiredIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'EXPIRED', limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (isTerminatedIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'TERMINATED', limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (isCancelledIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'CANCELLED', limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (isActiveIntent) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'ACTIVE', limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (statusFilter) {
              contractsRpcResult = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: statusFilter, limit: 10 },
                this.snapshotRpcTimeoutMs,
              );
            } else if (keyword) {
              contractsRpcResult = await this.safeBoundedRpc<any[]>(
                this.contractClient,
                { cmd: ProviderContractPatterns.SEARCH },
                { providerId, query: keyword },
                this.snapshotRpcTimeoutMs,
              );
            } else {
              contractsRpcResult = await this.safeBoundedRpc<any[]>(
                this.contractClient,
                { cmd: ProviderContractPatterns.EXPIRING },
                { providerId },
                this.snapshotRpcTimeoutMs,
              );
            }

            if (contractsRpcResult.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'CONTRACTS',
                'Quản lý hợp đồng (Contract Service)',
                '/provider/contracts',
              );
            }
            const res = contractsRpcResult.data;
            contractsList = Array.isArray(res) ? res : res?.data || [];

            if (keyword && contractsList.length === 0) {
              // Service-aware contract retrieval: find contracts containing this service in c.services
              const allContractsRpc = await this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: statusFilter || undefined, limit: 100 },
                this.snapshotRpcTimeoutMs,
              );
              const allContracts = Array.isArray(allContractsRpc.data)
                ? allContractsRpc.data
                : allContractsRpc.data?.data || [];
              const normKw = normalizeVietnamese(keyword);
              const matchedByService = allContracts.filter((c: any) => {
                const cServices = Array.isArray(c.services) ? c.services : [];
                const serviceMatch = cServices.some((s: any) => {
                  const sName = s.serviceName || s.name || s.service?.name;
                  return sName && normalizeVietnamese(sName).includes(normKw);
                });
                if (serviceMatch) return true;
                if (c.roomId && /(?:thuê phòng|phòng trọ|căn hộ|cho thuê)/i.test(normKw)) return true;
                return false;
              });
              if (matchedByService.length > 0) {
                contractsList = matchedByService;
              }
            }

            const items = (Array.isArray(contractsList) ? contractsList : [])
              .slice(0, 10)
              .map((c: any, idx: number) => {
                const tenantToken = `[[TENANT_CTR_${idx + 1}]]`;
                const routeToken = `[[ROUTE_CTR_${idx + 1}]]`;
                const realName =
                  c.customerName || c.customer?.name || c.tenantName || `Khách hàng #${idx + 1}`;
                const realRoute = c.id ? `/provider/contracts/${c.id}` : `/provider/contracts`;

                if (vault) {
                  vault.tokenToName.set(tenantToken, realName);
                  vault.tokenToRoute.set(routeToken, {
                    route: realRoute,
                    title: `Hợp đồng ${c.contractNumber || c.code || ''}`.trim() || 'Xem hợp đồng',
                  });
                }

                const serviceNames = Array.isArray(c.services)
                  ? c.services
                    .map((s: any) => s.serviceName || s.name || s.service?.name)
                    .filter((name: any) => name && name !== 'Chưa có tên dịch vụ')
                  : [];
                if (serviceNames.length === 0 && (c.roomName || c.room?.roomNumber)) {
                  serviceNames.push(`Thuê phòng ${c.roomName || c.room?.roomNumber}`);
                }

                const isDraft = c.status === 'DRAFT';
                const statusLabel = isDraft
                  ? 'Yêu cầu mới / Chờ xử lý'
                  : formatStatusLabel(c.status, CONTRACT_STATUS_LABELS, c.status || 'Chưa rõ');

                return {
                  contractNumber: c.contractNumber || c.code || String(c.id).slice(0, 8),
                  status: c.status,
                  statusLabel,
                  isEffective: c.status === 'ACTIVE',
                  isPendingRequest: isDraft,
                  tenantRef: tenantToken,
                  targetRouteToken: routeToken,
                  room: c.roomName || c.room?.roomNumber || undefined,
                  services: serviceNames.length > 0 ? serviceNames : undefined,
                  endDate: c.endDate ? new Date(c.endDate).toLocaleDateString('vi-VN') : null,
                };
              });

            const uniqueCustCount = new Set(
              contractsList.map((c: any) => c.customerId).filter(Boolean),
            ).size;

            const summary =
              items.length > 0
                ? `Tìm thấy ${items.length} hợp đồng${keyword ? ` liên quan đến '${keyword}'` : ''}${statusFilter ? ` (trạng thái ${statusFilter})` : isDraftIntent ? ' yêu cầu mới / chờ xử lý' : ''} thuộc ${uniqueCustCount} khách hàng: ` +
                items
                  .map(
                    (i: any) =>
                      `hợp đồng ${i.contractNumber} của khách ${i.tenantRef} (trạng thái: ${i.statusLabel}, phòng ${i.room || 'chưa xếp'}${i.services ? `, dịch vụ: ${i.services.join(', ')}` : ''}${i.endDate ? `, hết hạn: ${i.endDate}` : ''})`,
                  )
                  .join('; ')
                : 'Không tìm thấy hợp đồng nào phù hợp.';

            return {
              domain: 'CONTRACTS',
              count: items.length,
              totalContractsWithService: contractsList.length,
              uniqueCustomersWithService: uniqueCustCount,
              items,
              summary,
              guidance: {
                statusGlossary: {
                  DRAFT: 'Yêu cầu hợp đồng mới từ khách, chờ Bạn duyệt/xử lý (chưa có hiệu lực)',
                  PENDING_SIGNATURE: 'Hợp đồng chờ ký số',
                  ACTIVE: 'Hợp đồng đang có hiệu lực (đang sử dụng dịch vụ)',
                  EXPIRED: 'Hợp đồng đã hết hạn',
                  TERMINATED: 'Hợp đồng đã chấm dứt (đã từng sử dụng dịch vụ)',
                  CANCELLED: 'Hợp đồng đã hủy',
                },
                answeringRules: [
                  'Nếu người dùng hỏi "khách hàng nào yêu cầu hợp đồng" hoặc "hợp đồng chờ xử lý": BẮT BUỘC chỉ trả lời các hợp đồng trạng thái DRAFT (Yêu cầu mới / Chờ xử lý). Hợp đồng DRAFT KHÔNG PHẢI là hợp đồng đang có hiệu lực.',
                  'Hợp đồng đang có hiệu lực là hợp đồng trạng thái ACTIVE.',
                  'Khi tìm kiếm hợp đồng theo dịch vụ hoặc người dùng: BẮT BUỘC sử dụng số lượng hợp đồng (totalContractsWithService) và số lượng khách hàng thực tế (uniqueCustomersWithService) để trả lời đầy đủ số lượng khách đã và đang sử dụng dịch vụ.',
                ],
              },
            };
          }

          case 'PROPERTIES_ROOMS': {
            if (providerType === 'EXTERNAL_SERVICE') {
              return {
                domain: 'PROPERTIES_ROOMS',
                error: 'Nhà cung cấp dịch vụ ngoài không quản lý bất động sản.',
              };
            }

            if (queryType === 'STATISTICS') {
              const [roomsCountRpc, statusDistRpc, allRoomsRpc, propertiesRpc] = await Promise.all([
                this.safeBoundedRpc<number>(
                  this.catalogClient,
                  { cmd: CatalogPatterns.ROOMS_COUNT_BY_PROVIDER },
                  { providerId },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<Record<string, number>>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.STATUS_DISTRIBUTION },
                  { providerId },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<any[]>(
                  this.catalogClient,
                  { cmd: CatalogPatterns.ROOMS_FIND_BY_PROVIDER },
                  { providerId },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<any[]>(
                  this.catalogClient,
                  { cmd: CatalogPatterns.PROPERTIES_FIND_BY_PROVIDER },
                  { providerId },
                  this.snapshotRpcTimeoutMs,
                ),
              ]);

              if (roomsCountRpc.isUnavailable && allRoomsRpc.isUnavailable && propertiesRpc.isUnavailable) {
                return this.createServiceUnavailableResponse(
                  'PROPERTIES_ROOMS',
                  'Quản lý bất động sản & phòng (Catalog Service)',
                  '/provider/properties',
                );
              }

              const roomsCount = roomsCountRpc.data;
              const statusDist = statusDistRpc.data;
              const allRooms = allRoomsRpc.data;
              const properties = propertiesRpc.data;
              const distMap = (statusDist || {}) as Record<string, number>;

              let rawRoomsList: any[] = Array.isArray(allRooms) ? allRooms : [];
              // Fallback for partial mocks/snapshots where ROOMS_FIND_BY_PROVIDER isn't populated but PROPERTIES_FIND_BY_PROVIDER has nested blocks/floors/rooms
              if (rawRoomsList.length === 0 && Array.isArray(properties)) {
                rawRoomsList = properties.flatMap((p: any) =>
                  Array.isArray(p.blocks)
                    ? p.blocks.flatMap((b: any) =>
                        Array.isArray(b.floors)
                          ? b.floors.flatMap((f: any) =>
                              (Array.isArray(f.rooms) ? f.rooms : []).map((r: any) => ({
                                ...r,
                                propertyId: p.id,
                                floor: {
                                  ...f,
                                  block: {
                                    ...b,
                                    property: { id: p.id, propertyName: p.propertyName, status: p.status },
                                  },
                                },
                              })),
                            )
                          : [],
                      )
                    : Array.isArray(p.rooms)
                      ? p.rooms.map((r: any) => ({ ...r, propertyId: p.id }))
                      : [],
                );
              }

              const roomIds = rawRoomsList.map((r: any) => r.id).filter(Boolean);
              let roomContracts: any[] = [];
              if (roomIds.length > 0) {
                const byIds = await this.sendBoundedRpc<any[]>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS },
                  { providerId, roomIds, includePending: true },
                  this.snapshotRpcTimeoutMs,
                ).catch(() => null);
                if (Array.isArray(byIds) && byIds.length > 0) {
                  roomContracts = byIds;
                } else {
                  const activeFallback = await this.sendBoundedRpc<any[]>(
                    this.contractClient,
                    { cmd: ProviderContractPatterns.FIND },
                    { providerId, status: 'ACTIVE', limit: 200 },
                    this.snapshotRpcTimeoutMs,
                  ).catch(() => []);
                  roomContracts = Array.isArray(activeFallback)
                    ? activeFallback
                    : (activeFallback as any)?.data || [];
                }
              }

              const occupancy = classifyProviderRooms(rawRoomsList, roomContracts);
              const totalRooms =
                rawRoomsList.length > 0
                  ? occupancy.totalRooms
                  : Number(roomsCount || 0);
              const occupiedRooms =
                rawRoomsList.length > 0
                  ? occupancy.occupiedRooms
                  : Math.min(Number(distMap.ACTIVE || 0), totalRooms);
              const reservedRooms = rawRoomsList.length > 0 ? occupancy.reservedRooms : 0;
              const vacantRooms =
                rawRoomsList.length > 0
                  ? occupancy.vacantRooms
                  : Math.max(0, totalRooms - occupiedRooms);
              const unavailableRooms = rawRoomsList.length > 0 ? occupancy.unavailableRooms : 0;
              const occupancyRatePercent =
                totalRooms > 0 ? Number(((occupiedRooms / totalRooms) * 100).toFixed(1)) : 0;

              const classifiedByRoomId = new Map(
                occupancy.classifiedRooms.map((item) => [item.roomId, item]),
              );

              const propertiesList = (Array.isArray(properties) ? properties : []).map((p: any) => {
                const pRooms = rawRoomsList.filter((r: any) => {
                  const pid = r.propertyId || r.floor?.block?.property?.id || r.roomType?.propertyId;
                  return pid === p.id;
                });
                const pSourceRooms = pRooms.length > 0 ? pRooms : (Array.isArray(p.rooms) ? p.rooms : []);
                const pBreakdown = classifyProviderRooms(pSourceRooms, roomContracts);
                const pTotal = pSourceRooms.length > 0 ? pBreakdown.totalRooms : Number(p.totalRooms || 0);
                return {
                  id: p.id,
                  propertyName: p.propertyName,
                  address: p.address,
                  status: p.status,
                  blocksCount: Array.isArray(p.blocks) ? p.blocks.length : 0,
                  totalRooms: pTotal,
                  occupiedRooms: pBreakdown.occupiedRooms,
                  reservedRooms: pBreakdown.reservedRooms,
                  vacantRooms: pBreakdown.vacantRooms,
                  unavailableRooms: pBreakdown.unavailableRooms,
                  occupancyRatePercent:
                    pTotal > 0 ? Number(((pBreakdown.occupiedRooms / pTotal) * 100).toFixed(1)) : 0,
                };
              });

              const roomTypeMap = new Map<string, { name: string; totalRooms: number; occupiedRooms: number; reservedRooms: number; vacantRooms: number; price?: number }>();
              for (const r of rawRoomsList) {
                const rtName = r.roomType?.typeName || r.roomType?.name || 'Phòng tiêu chuẩn';
                let rt = roomTypeMap.get(rtName);
                if (!rt) {
                  rt = {
                    name: rtName,
                    totalRooms: 0,
                    occupiedRooms: 0,
                    reservedRooms: 0,
                    vacantRooms: 0,
                    price: r.roomType?.basePrice ? Number(r.roomType.basePrice) : r.roomType?.price ? Number(r.roomType.price) : undefined,
                  };
                  roomTypeMap.set(rtName, rt);
                }
                rt.totalRooms += 1;
                const state = classifiedByRoomId.get(r.id)?.rentalState;
                if (state === 'OCCUPIED') {
                  rt.occupiedRooms += 1;
                } else if (state === 'RESERVED') {
                  rt.reservedRooms += 1;
                } else if (state === 'VACANT') {
                  rt.vacantRooms += 1;
                }
              }
              const roomTypeBreakdown = Array.from(roomTypeMap.values()).map(rt => ({
                ...rt,
                occupancyRatePercent: rt.totalRooms > 0 ? Number(((rt.occupiedRooms / rt.totalRooms) * 100).toFixed(1)) : 0,
              })).sort((a, b) => b.occupiedRooms - a.occupiedRooms);
              const mostPopularRoomType = roomTypeBreakdown[0];

              const summaryParts: string[] = [
                `Bạn có ${propertiesList.length} bất động sản, tổng ${totalRooms} phòng: ${occupiedRooms} phòng đang thuê (tỷ lệ lấp đầy ${occupancyRatePercent}%)`,
                `${vacantRooms} phòng trống sẵn sàng cho thuê`,
              ];
              if (reservedRooms > 0) {
                summaryParts.push(`${reservedRooms} phòng đang giữ chỗ chờ hoàn tất hợp đồng (${occupancy.reservedRoomNumbers.slice(0, 10).join(', ')})`);
              }
              if (unavailableRooms > 0) {
                summaryParts.push(`${unavailableRooms} phòng đang bảo trì/ngừng khai thác`);
              }

              return {
                domain: 'PROPERTIES_ROOMS',
                totalProperties: propertiesList.length,
                propertiesList,
                totalRooms,
                occupiedRooms,
                reservedRooms,
                vacantRooms,
                unavailableRooms,
                vacantRoomNumbers: occupancy.vacantRoomNumbers.slice(0, 10),
                reservedRoomNumbers: occupancy.reservedRoomNumbers.slice(0, 10),
                occupiedRoomNumbers: occupancy.occupiedRoomNumbers.slice(0, 10),
                roomTypeBreakdown,
                mostPopularRoomType: mostPopularRoomType ? {
                  name: mostPopularRoomType.name,
                  occupiedRooms: mostPopularRoomType.occupiedRooms,
                  totalRooms: mostPopularRoomType.totalRooms,
                  occupancyRatePercent: mostPopularRoomType.occupancyRatePercent,
                } : undefined,
                occupancyRatePercent,
                targetRoute: '/provider/properties',
                summary:
                  `${summaryParts.join(', ')}${mostPopularRoomType ? `, loại phòng '${mostPopularRoomType.name}' được thuê nhiều nhất (${mostPopularRoomType.occupiedRooms}/${mostPopularRoomType.totalRooms} phòng)` : ''}${occupancy.vacantRoomNumbers.length > 0
                    ? `; danh sách phòng trống sẵn sàng: ${occupancy.vacantRoomNumbers.slice(0, 10).join(', ')}`
                    : ''
                  }${occupancy.occupiedRoomNumbers.length > 0
                    ? `; phòng đang có khách: ${occupancy.occupiedRoomNumbers.slice(0, 10).join(', ')}`
                    : ''
                  }.`,
                guidance: {
                  hierarchy: 'Property (Tòa nhà / Bất động sản) -> Block (Khối nhà) -> Floor (Tầng) -> RoomType (Loại phòng) -> Room (Phòng cụ thể)',
                  technicalStatuses: {
                    ACTIVE: 'Hạ tầng kỹ thuật phòng hoạt động bình thường',
                    MAINTENANCE: 'Đang bảo dưỡng / sửa chữa thiết bị (không phải phòng trống)',
                    INACTIVE: 'Tạm ngừng khai thác (không phải phòng trống)',
                  },
                  rentalStatuses: {
                    OCCUPIED: 'Đang có khách thuê (có hợp đồng ACTIVE hiệu lực)',
                    RESERVED: 'Đang giữ chỗ / chờ hoàn tất (có hợp đồng DRAFT, PENDING_PAYMENT, PENDING_SIGNATURE hoặc WAIT — không được tính là phòng trống)',
                    AVAILABLE: 'Phòng trống sẵn sàng cho thuê (phòng và toàn bộ Property/Block/Floor đều ACTIVE, không gắn hợp đồng hiệu lực hoặc chờ hoàn tất)',
                  },
                  businessRules: [
                    'Phòng trống (vacantRooms / vacantRoomNumbers): Chỉ tính các phòng có hạ tầng ACTIVE ở cả 4 cấp (Property -> Block -> Floor -> Room) và KHÔNG gắn hợp đồng ACTIVE, DRAFT, PENDING_PAYMENT, PENDING_SIGNATURE, WAIT.',
                    'Phòng đang giữ chỗ (reservedRooms / reservedRoomNumbers): Phòng gắn hợp đồng DRAFT, PENDING_PAYMENT, PENDING_SIGNATURE hoặc WAIT.',
                    'Phòng đang cho thuê (occupiedRooms): Phòng có hợp đồng ACTIVE.',
                    'Tỷ lệ lấp đầy: occupiedRooms / totalRooms * 100%.',
                    'mostPopularRoomType: Loại phòng có số lượng phòng đang được thuê nhiều nhất.',
                  ],
                  answeringRules: [
                    'Khi người dùng hỏi còn bao nhiêu phòng trống hoặc phòng nào trống: BẮT BUỘC dùng vacantRooms và vacantRoomNumbers; KHÔNG tính nhầm phòng giữ chỗ (reservedRooms), bảo trì hay ngừng khai thác thành phòng trống.',
                    'Khi người dùng hỏi loại phòng nào được thuê nhiều nhất hoặc tỷ lệ lấp đầy: BẮT BUỘC dùng mostPopularRoomType và roomTypeBreakdown để trả lời cụ thể số lượng phòng đang thuê và tổng số phòng.',
                  ],
                },
              };
            }

            const isMaintenanceIntent =
              /(?:bảo trì|bao tri|sua chua|sửa chữa|maintenance)/i.test(effectiveQuery) ||
              statusFilter === 'MAINTENANCE';

            if (isMaintenanceIntent) {
              const roomsRpc = await this.safeBoundedRpc<any[]>(
                this.catalogClient,
                { cmd: CatalogPatterns.ROOMS_SEARCH_FOR_PROVIDER },
                { providerId, query: keyword, status: 'MAINTENANCE' },
                this.snapshotRpcTimeoutMs,
              );
              if (roomsRpc.isUnavailable) {
                return this.createServiceUnavailableResponse(
                  'PROPERTIES_ROOMS',
                  'Quản lý bất động sản & phòng (Catalog Service)',
                  '/provider/properties',
                );
              }
              const allMaint = (Array.isArray(roomsRpc.data) ? roomsRpc.data : []).filter(
                (r: any) => r.status === 'MAINTENANCE',
              );
              if (allMaint.length > 0) {
                const items = allMaint.map((room: any, idx: number) => {
                  const propLabel =
                    room.floor?.block?.property?.propertyName ||
                    room.roomType?.property?.propertyName ||
                    '';
                  const roomRouteToken = `[[ROUTE_ROOM_MAINT_${idx + 1}]]`;
                  const propId =
                    room.floor?.block?.property?.id ||
                    room.roomType?.property?.id ||
                    room.propertyId;
                  if (vault) {
                    vault.tokenToRoute.set(roomRouteToken, {
                      route: propId ? `/provider/properties/${propId}` : '/provider/properties',
                      title: `Phòng ${room.roomNumber}`,
                    });
                  }
                  return {
                    roomNumber: room.roomNumber,
                    propertyName: propLabel,
                    status: 'MAINTENANCE',
                    statusLabel: 'Đang bảo trì kỹ thuật',
                    targetRouteToken: roomRouteToken,
                  };
                });
                return {
                  domain: 'PROPERTIES_ROOMS',
                  found: true,
                  type: 'ROOMS_LIST',
                  filter: 'MAINTENANCE',
                  maintenanceRoomsCount: items.length,
                  count: items.length,
                  items,
                  targetRoute: '/provider/properties',
                  summary: `Hiện tại bạn có ${items.length} phòng đang ở trạng thái bảo trì kỹ thuật: ${items.map((i: any) => `phòng ${i.roomNumber}${i.propertyName ? ` (${i.propertyName})` : ''}`).join(', ')}.`,
                  guidance: {
                    answeringRules: [
                      `Hiện có đúng ${items.length} phòng đang bảo trì. Nêu rõ số phòng cụ thể: ${items.map((i: any) => i.roomNumber).join(', ')}.`,
                    ],
                  },
                };
              } else {
                return {
                  domain: 'PROPERTIES_ROOMS',
                  found: true,
                  type: 'ROOMS_LIST',
                  filter: 'MAINTENANCE',
                  maintenanceRoomsCount: 0,
                  count: 0,
                  items: [],
                  targetRoute: '/provider/properties',
                  summary:
                    'Hiện tại hệ thống không ghi nhận phòng nào đang ở trạng thái bảo trì kỹ thuật. Toàn bộ các phòng đều đang hoạt động bình thường.',
                  guidance: {
                    answeringRules: [
                      'Không có phòng nào đang bảo trì. Toàn bộ phòng đều đang hoạt động bình thường.',
                    ],
                  },
                };
              }
            }

            const roomsRpc = await this.safeBoundedRpc<any[]>(
              this.catalogClient,
              { cmd: CatalogPatterns.ROOMS_SEARCH_FOR_PROVIDER },
              { providerId, query: keyword },
              this.snapshotRpcTimeoutMs,
            );

            if (roomsRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'PROPERTIES_ROOMS',
                'Quản lý bất động sản & phòng (Catalog Service)',
                '/provider/properties',
              );
            }

            const rooms = Array.isArray(roomsRpc.data) ? roomsRpc.data : [];

            if (rooms.length > 0) {
              const room = rooms[0];
              const propId =
                room.floor?.block?.property?.id ||
                room.roomType?.property?.id ||
                room.propertyId;
              const propertyName =
                room.floor?.block?.property?.propertyName ||
                room.roomType?.property?.propertyName;
              const blockName = room.floor?.block?.blockName;
              const floorName = room.floor?.floorName;
              const roomTypeName = room.roomType?.typeName;
              const area = room.roomType?.area ? Number(room.roomType.area) : undefined;
              const maxOccupancy = room.roomType?.maxOccupancy;
              const pricing = room.roomType?.services?.[0]?.prices?.[0];
              const rentPrice = pricing?.price ? Number(pricing.price) : undefined;
              const rentUnit = pricing?.unit || 'tháng';

              const roomRoute = propId ? `/provider/properties/${propId}` : `/provider/properties`;
              const roomRouteToken = `[[ROUTE_ROOM_${room.id || 'DETAIL'}]]`;
              if (vault) {
                vault.tokenToRoute.set(roomRouteToken, {
                  route: roomRoute,
                  title: `Phòng ${room.roomNumber}`,
                });
              }

              let tenantToken: string | undefined;
              let contractRouteToken: string | undefined;
              let matchedContracts: any[] = [];

              if (room.id) {
                matchedContracts = await this.sendBoundedRpc<any[]>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.FIND_ACTIVE_BY_ROOM_IDS },
                  { providerId, roomIds: [room.id], includePending: true },
                  this.snapshotRpcTimeoutMs,
                ).catch(() => []);
              }

              const singleBreakdown = classifyProviderRooms([room], matchedContracts);
              const singleClassified = singleBreakdown.classifiedRooms[0];
              const targetContract =
                singleClassified?.activeContract || singleClassified?.reservedContract;

              if (targetContract) {
                tenantToken = `[[TENANT_ROOM_${room.id}]]`;
                contractRouteToken = `[[ROUTE_CTR_ROOM_${room.id}]]`;
                const realCustName =
                  targetContract.customerName ||
                  targetContract.customer?.name ||
                  targetContract.tenantName ||
                  'Khách thuê';
                const realContractRoute = `/provider/contracts/${targetContract.id}`;

                if (vault) {
                  vault.tokenToName.set(tenantToken, realCustName);
                  vault.tokenToRoute.set(contractRouteToken, {
                    route: realContractRoute,
                    title: `Hợp đồng phòng ${room.roomNumber}`,
                  });
                }
              }

              const propLabel = propertyName
                ? /^(?:tòa|toa)\s+/i.test(propertyName)
                  ? propertyName
                  : `Tòa ${propertyName}`
                : '';

              const hierarchyBreadcrumb = [
                propLabel,
                blockName ? `Block ${blockName}` : '',
                floorName ? `Tầng ${floorName}` : '',
                roomTypeName ? `Loại ${roomTypeName}` : '',
                `Phòng ${room.roomNumber}`,
              ]
                .filter(Boolean)
                .join(' -> ');

              const rentalState = singleClassified?.rentalState || 'VACANT';
              const isOccupied = rentalState === 'OCCUPIED';
              const isReserved = rentalState === 'RESERVED';
              const isMaintenance = rentalState === 'MAINTENANCE';
              const isInactive = rentalState === 'INACTIVE';
              const hierarchyActive = singleClassified?.hierarchyActive ?? isRoomHierarchyActive(room);
              const rentalStatus =
                rentalState === 'VACANT' ? 'AVAILABLE' : rentalState;
              const rentalStatusLabel = isOccupied
                ? 'Đang có khách thuê'
                : isReserved
                  ? 'Đang giữ chỗ (chờ hoàn tất hợp đồng)'
                  : isMaintenance
                    ? 'Đang bảo trì kỹ thuật'
                    : isInactive
                      ? 'Ngừng khai thác'
                      : 'Phòng trống, sẵn sàng cho thuê';

              const roomTypeLabel = roomTypeName ? `loại ${roomTypeName}${area ? `, ${area}m²` : ''}` : '';
              const propertyLabel = propLabel ? `thuộc ${propLabel}` : '';
              const descPart = [propertyLabel, roomTypeLabel ? `(${roomTypeLabel})` : ''].filter(Boolean).join(' ');

              const summaryText = isOccupied
                ? `Phòng ${room.roomNumber} ${descPart} (vị trí: ${hierarchyBreadcrumb}) hiện đang có khách thuê (${tenantToken})${maxOccupancy ? `, sức chứa tối đa ${maxOccupancy} người` : ''}${rentPrice ? `, giá tham khảo ${rentPrice.toLocaleString('vi-VN')} đ/${rentUnit}` : ''}.`
                : isReserved
                  ? `Phòng ${room.roomNumber} ${descPart} (vị trí: ${hierarchyBreadcrumb}) hiện đang giữ chỗ cho khách (${tenantToken}) theo hợp đồng trạng thái ${formatStatusLabel(targetContract?.status, CONTRACT_STATUS_LABELS, 'Chờ hoàn tất')}, KHÔNG phải phòng trống${maxOccupancy ? `, sức chứa tối đa ${maxOccupancy} người` : ''}${rentPrice ? `, giá tham khảo ${rentPrice.toLocaleString('vi-VN')} đ/${rentUnit}` : ''}.`
                  : isMaintenance
                    ? `Phòng ${room.roomNumber} ${descPart} (vị trí: ${hierarchyBreadcrumb}) hiện đang bảo trì kỹ thuật, chưa sẵn sàng cho thuê.`
                    : isInactive
                      ? `Phòng ${room.roomNumber} ${descPart} (vị trí: ${hierarchyBreadcrumb}) hiện đang ngừng khai thác${!hierarchyActive ? ' (tầng/block/tòa nhà chưa kích hoạt)' : ''}, chưa sẵn sàng cho thuê.`
                      : `Phòng ${room.roomNumber} ${descPart} (vị trí: ${hierarchyBreadcrumb}) hiện đang trống, sẵn sàng cho thuê${maxOccupancy ? `, sức chứa tối đa ${maxOccupancy} người` : ''}${rentPrice ? `, giá tham khảo ${rentPrice.toLocaleString('vi-VN')} đ/${rentUnit}` : ''}.`;

              return {
                domain: 'PROPERTIES_ROOMS',
                found: true,
                type: 'ROOM_DETAIL',
                roomNumber: room.roomNumber,
                propertyName: propertyName || undefined,
                blockName: blockName || undefined,
                floorName: floorName || undefined,
                roomType: roomTypeName || undefined,
                area: area || undefined,
                maxOccupancy: maxOccupancy || undefined,
                referenceRentPrice: rentPrice || undefined,
                rentUnit,
                technicalStatus: room.status,
                hierarchyActive,
                rentalStatus,
                rentalStatusLabel,
                ...(targetContract?.status ? { contractStatus: targetContract.status } : {}),
                hierarchyBreadcrumb,
                targetRoomRouteToken: roomRouteToken,
                ...(tenantToken ? { currentTenantRef: tenantToken } : {}),
                ...(contractRouteToken ? { activeContractRouteToken: contractRouteToken } : {}),
                summary: summaryText,
                guidance: {
                  hierarchy: 'Property (Tòa nhà / Bất động sản) -> Block (Khối nhà) -> Floor (Tầng) -> RoomType (Loại phòng) -> Room (Phòng cụ thể)',
                  technicalStatuses: {
                    ACTIVE: 'Hạ tầng kỹ thuật phòng hoạt động bình thường',
                    MAINTENANCE: 'Đang bảo dưỡng / sửa chữa thiết bị (không cho thuê)',
                    INACTIVE: 'Tạm ngừng khai thác (không cho thuê)',
                  },
                  rentalStatuses: {
                    OCCUPIED: 'Đang có khách thuê (có hợp đồng ACTIVE hiệu lực)',
                    RESERVED: 'Đang giữ chỗ / chờ hoàn tất (có hợp đồng DRAFT, PENDING_PAYMENT, PENDING_SIGNATURE hoặc WAIT — không phải phòng trống)',
                    MAINTENANCE: 'Đang bảo trì kỹ thuật',
                    INACTIVE: 'Phòng hoặc tầng/block/tòa nhà ngừng khai thác',
                    AVAILABLE: 'Phòng trống, sẵn sàng cho thuê (cả 4 cấp ACTIVE và không gắn hợp đồng hiệu lực hoặc chờ hoàn tất)',
                  },
                  businessRules: [
                    'Nêu đầy đủ vị trí phân cấp của phòng: Tòa nhà -> Block -> Tầng -> Loại phòng -> Phòng.',
                    'Nếu rentalStatus = OCCUPIED: Phòng đang có khách thuê theo hợp đồng ACTIVE.',
                    'Nếu rentalStatus = RESERVED: Phòng đang giữ chỗ theo hợp đồng DRAFT/PENDING_PAYMENT/PENDING_SIGNATURE/WAIT, tuyệt đối không trả lời là phòng trống.',
                    'Nếu rentalStatus = MAINTENANCE hoặc INACTIVE: Phòng không khả dụng để cho thuê.',
                    'Nếu rentalStatus = AVAILABLE: Phòng trống, sẵn sàng cho thuê (4 cấp ACTIVE và không có hợp đồng gắn kèm).',
                  ],
                },
              };
            }

            // Fallback: Property / Building search if keyword refers to property name or building
            const matchedPropertiesRpc = await this.safeBoundedRpc<any[]>(
              this.catalogClient,
              { cmd: CatalogPatterns.PROPERTIES_SEARCH_FOR_PROVIDER },
              { providerId, query: keyword },
              this.snapshotRpcTimeoutMs,
            );

            if (matchedPropertiesRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'PROPERTIES_ROOMS',
                'Quản lý bất động sản & phòng (Catalog Service)',
                '/provider/properties',
              );
            }

            const matchedProperties = Array.isArray(matchedPropertiesRpc.data) ? matchedPropertiesRpc.data : [];

            if (matchedProperties.length > 0) {
              const prop = matchedProperties[0];
              const blocks = Array.isArray(prop.blocks) ? prop.blocks : [];
              const totalFloors = blocks.reduce((sum: number, b: any) => sum + (Array.isArray(b.floors) ? b.floors.length : 0), 0);
              const allRooms = blocks.flatMap((b: any) => (Array.isArray(b.floors) ? b.floors.flatMap((f: any) => f.rooms || []) : []));
              const propRouteToken = `[[ROUTE_PROP_${prop.id}]]`;
              if (vault) {
                vault.tokenToRoute.set(propRouteToken, {
                  route: `/provider/properties/${prop.id}`,
                  title: `Tòa ${prop.propertyName}`,
                });
              }

              return {
                domain: 'PROPERTIES_ROOMS',
                found: true,
                type: 'PROPERTY_DETAIL',
                propertyId: prop.id,
                propertyName: prop.propertyName,
                address: prop.address,
                status: prop.status,
                blocksCount: blocks.length,
                floorsCount: totalFloors,
                totalRoomsCount: allRooms.length,
                targetRouteToken: propRouteToken,
                summary: `Bất động sản ${prop.propertyName} (địa chỉ: ${prop.address}) gồm ${blocks.length} block, ${totalFloors} tầng và tổng cộng ${allRooms.length} phòng.`,
                guidance: {
                  hierarchy: 'Property (Tòa nhà / Bất động sản) -> Block (Khối nhà) -> Floor (Tầng) -> RoomType (Loại phòng) -> Room (Phòng cụ thể)',
                  businessRules: [
                    'Khi hỏi về tòa nhà / bất động sản: Nêu rõ tên tòa nhà, địa chỉ, số block, số tầng và tổng số phòng.',
                  ],
                },
              };
            }

            return {
              domain: 'PROPERTIES_ROOMS',
              found: false,
              message: `Không tìm thấy phòng hoặc bất động sản khớp với "${keyword}"`,
            };
          }

          case 'BILLING_INVOICES': {
            const invoicesRpc = await this.safeBoundedRpc<any>(
              this.billingClient,
              { cmd: ProviderBillingPatterns.INVOICES_FIND },
              {
                providerId,
                query: {
                  search: keyword || undefined,
                  status: statusFilter || (keyword ? undefined : 'UNPAID'),
                  limit: 50,
                },
              },
              this.snapshotRpcTimeoutMs,
            );

            if (invoicesRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'BILLING_INVOICES',
                'Hóa đơn & Thu tiền (Billing Service)',
                '/provider/billing',
              );
            }

            const invoicesRes = invoicesRpc.data;
            const list = Array.isArray(invoicesRes) ? invoicesRes : invoicesRes?.data || [];
            if (list.length === 0) {
              return {
                domain: 'BILLING_INVOICES',
                count: 0,
                message: 'Không có hóa đơn nào khớp yêu cầu.',
              };
            }

            const invCustomerIds = list.map((inv: any) => inv.customerId).filter(Boolean);
            const invCustomerNames = await this.resolveCustomerNames(invCustomerIds, 2500);

            const items = list.slice(0, 10).map((inv: any, idx: number) => {
              const invRouteToken = `[[ROUTE_INV_${idx + 1}]]`;
              const realRoute = inv.id
                ? `/provider/billing?search=${encodeURIComponent(inv.invoiceNumber || inv.id)}`
                : `/provider/billing?status=UNPAID`;
              const custToken = `[[TENANT_INV_${idx + 1}]]`;
              const realName =
                inv.customerName ||
                inv.customer?.name ||
                invCustomerNames.get(inv.customerId) ||
                `Khách hàng #${idx + 1}`;

              if (vault) {
                vault.tokenToRoute.set(invRouteToken, {
                  route: realRoute,
                  title: `Hóa đơn ${inv.invoiceNumber || ''}`.trim() || 'Xem hóa đơn',
                });
                vault.tokenToName.set(custToken, realName);
              }

              return {
                invoiceNumber: inv.invoiceNumber || String(inv.id).slice(0, 8),
                amountVnd: Number(inv.total ?? inv.totalAmount ?? 0),
                status: inv.status || 'UNPAID',
                tenantRef: custToken,
                targetRouteToken: invRouteToken,
              };
            });

            const isDebtorRankingIntent =
              /(?:nợ nhiều nhất|nợ tiền nhiều nhất|ai nợ|khách nào nợ|top nợ|nợ nhiều tiền|ai nợ tiền)/i.test(
                effectiveQuery,
              );
            const isUnpaidRoomsIntent =
              /(?:phòng nào chưa đóng|phòng nào nợ|phòng chưa thanh toán|chưa đóng tiền)/i.test(
                effectiveQuery,
              );

            const unpaidInvoices = list.filter(
              (inv: any) => inv.status === 'UNPAID' || inv.status === 'OVERDUE',
            );
            const debtorMap = new Map<
              string,
              {
                customerId: string;
                customerName: string;
                tenantRef: string;
                totalDebt: number;
                unpaidCount: number;
                invoices: string[];
                rooms: string[];
              }
            >();

            for (const inv of unpaidInvoices) {
              const cid = inv.customerId || 'UNKNOWN';
              const realName =
                inv.customerName ||
                inv.customer?.name ||
                invCustomerNames.get(cid) ||
                'Khách nợ';
              let debtor = debtorMap.get(cid);
              if (!debtor) {
                const custToken = `[[TENANT_DBT_${debtorMap.size + 1}]]`;
                if (vault) {
                  vault.tokenToName.set(custToken, realName);
                }
                debtor = {
                  customerId: cid,
                  customerName: realName,
                  tenantRef: custToken,
                  totalDebt: 0,
                  unpaidCount: 0,
                  invoices: [],
                  rooms: [],
                };
                debtorMap.set(cid, debtor);
              }
              debtor.totalDebt += Number(inv.total ?? inv.totalAmount ?? 0);
              debtor.unpaidCount += 1;
              if (inv.invoiceNumber) debtor.invoices.push(inv.invoiceNumber);
              const rNum = inv.roomNumber || inv.room?.roomNumber;
              if (rNum && !debtor.rooms.includes(rNum)) debtor.rooms.push(rNum);
            }

            const topDebtors = Array.from(debtorMap.values()).sort(
              (a, b) => b.totalDebt - a.totalDebt,
            );
            const highestDebtCustomer = topDebtors[0];
            const unpaidRooms = Array.from(
              new Set(
                unpaidInvoices
                  .map((inv: any) => inv.roomNumber || inv.room?.roomNumber)
                  .filter(Boolean),
              ),
            );

            let summary = '';
            if (isDebtorRankingIntent && highestDebtCustomer) {
              summary =
                `Khách hàng nợ nhiều tiền nhất hiện tại là khách ${highestDebtCustomer.tenantRef} với tổng số tiền nợ là ${highestDebtCustomer.totalDebt.toLocaleString('vi-VN')} đ (qua ${highestDebtCustomer.unpaidCount} hóa đơn chưa thanh toán).` +
                (topDebtors.length > 1
                  ? ` Danh sách khách nợ: ` +
                    topDebtors
                      .slice(0, 5)
                      .map((d) => `khách ${d.tenantRef} nợ ${d.totalDebt.toLocaleString('vi-VN')} đ`)
                      .join('; ')
                  : '');
            } else if (isUnpaidRoomsIntent && unpaidRooms.length > 0) {
              const totalUnpaidAmount = unpaidInvoices.reduce(
                (acc: number, i: any) => acc + Number(i.total ?? i.totalAmount ?? 0),
                0,
              );
              summary = `Các phòng hiện chưa đóng tiền gồm: ${unpaidRooms.join(', ')} với tổng số tiền nợ là ${totalUnpaidAmount.toLocaleString('vi-VN')} đ (${unpaidInvoices.length} hóa đơn).`;
            } else {
              summary =
                items.length > 0
                  ? `Có ${items.length} hóa đơn${statusFilter ? ` trạng thái ${statusFilter}` : ''}: ` +
                    items
                      .map(
                        (i: any) =>
                          `hóa đơn ${i.invoiceNumber} của khách ${i.tenantRef} (số tiền ${Number(i.amountVnd).toLocaleString('vi-VN')} đ, trạng thái: ${i.status})`,
                      )
                      .join('; ')
                  : 'Không có hóa đơn nào phù hợp.';
              if (highestDebtCustomer && !statusFilter) {
                summary += ` Khách nợ nhiều nhất là khách ${highestDebtCustomer.tenantRef} (${highestDebtCustomer.totalDebt.toLocaleString('vi-VN')} đ).`;
              }
            }

            return {
              domain: 'BILLING_INVOICES',
              count: items.length,
              totalUnpaidInvoices: unpaidInvoices.length,
              highestDebtCustomer: highestDebtCustomer
                ? {
                    tenantRef: highestDebtCustomer.tenantRef,
                    totalDebtVnd: highestDebtCustomer.totalDebt,
                    unpaidInvoicesCount: highestDebtCustomer.unpaidCount,
                  }
                : undefined,
              topDebtors: topDebtors.slice(0, 5).map((d) => ({
                tenantRef: d.tenantRef,
                totalDebtVnd: d.totalDebt,
                unpaidCount: d.unpaidCount,
              })),
              unpaidRooms,
              items,
              summary,
              guidance: {
                statusGlossary: {
                  UNPAID: 'Chưa thanh toán (còn nợ)',
                  PAID: 'Đã thanh toán đủ',
                  OVERDUE: 'Quá hạn thanh toán',
                  CANCELLED: 'Đã hủy',
                },
                businessRules: [
                  'highestDebtCustomer: Khách hàng đang có tổng số tiền nợ lớn nhất.',
                  'topDebtors: Danh sách các khách hàng nợ tiền nhiều nhất xếp theo thứ tự giảm dần.',
                  'unpaidRooms: Danh sách các phòng có hóa đơn chưa thanh toán.',
                ],
                answeringRules: [
                  isDebtorRankingIntent && highestDebtCustomer
                    ? `Người dùng hỏi khách hàng nào nợ nhiều tiền nhất. BẮT BUỘC trả lời rõ: Khách hàng nợ nhiều nhất là khách ${highestDebtCustomer.tenantRef} với tổng nợ ${highestDebtCustomer.totalDebt.toLocaleString('vi-VN')} đ qua ${highestDebtCustomer.unpaidCount} hóa đơn chưa thanh toán.`
                    : isUnpaidRoomsIntent && unpaidRooms.length > 0
                      ? `Người dùng hỏi phòng nào chưa đóng tiền. BẮT BUỘC liệt kê danh sách phòng chưa thanh toán: ${unpaidRooms.join(', ')}.`
                      : 'Khi hỏi về nợ tiền hoặc hóa đơn chưa trả: Chỉ tính các hóa đơn UNPAID hoặc OVERDUE.',
                  'Nếu toàn bộ hóa đơn là PAID: Khách hàng không còn nợ tiền.',
                ],
              },
            };
          }

          case 'METERS_READINGS': {
            if (providerType === 'EXTERNAL_SERVICE') {
              return {
                domain: 'METERS_READINGS',
                error: 'Không áp dụng cho dịch vụ ngoài',
              };
            }

            // Room-specific reading lookup if queryType is DETAILS or keyword looks like a room number
            const isRoomQuery =
              queryType === 'DETAILS' ||
              (keyword && /^(?:phòng|phong|p\.?)?\s*[a-zA-Z0-9_-]+/i.test(keyword.trim()));
            if (isRoomQuery && keyword) {
              const strippedRoom = keyword.replace(/^(?:phòng|phong|p\.?)\s*/i, '').trim();
              const roomsRpc = await this.safeBoundedRpc<any[]>(
                this.catalogClient,
                { cmd: CatalogPatterns.ROOMS_SEARCH_FOR_PROVIDER },
                { providerId, query: strippedRoom || keyword },
                this.snapshotRpcTimeoutMs,
              );

              if (roomsRpc.isUnavailable) {
                return this.createServiceUnavailableResponse(
                  'METERS_READINGS',
                  'Ghi chỉ số điện nước (Billing Service)',
                  '/provider/meter-reading',
                );
              }

              const rooms = Array.isArray(roomsRpc.data) ? roomsRpc.data : [];

              if (rooms.length > 0) {
                const room = rooms[0];
                const now = new Date();
                const groupedRpc = await this.safeBoundedRpc<any>(
                  this.billingClient,
                  { cmd: ProviderBillingPatterns.METERS_GROUPED },
                  {
                    providerId,
                    roomIds: [room.id],
                    month: now.getMonth() + 1,
                    year: now.getFullYear(),
                  },
                  this.snapshotRpcTimeoutMs,
                );

                if (groupedRpc.isUnavailable) {
                  return this.createServiceUnavailableResponse(
                    'METERS_READINGS',
                    'Ghi chỉ số điện nước (Billing Service)',
                    '/provider/meter-reading',
                  );
                }

                const grouped = groupedRpc.data;
                const metersList = Array.isArray(grouped?.[room.id]) ? grouped[room.id] : [];
                const routeToken = '[[ROUTE_METERS]]';
                if (vault) {
                  vault.tokenToRoute.set(routeToken, {
                    route: '/provider/meter-reading',
                    title: 'Ghi chỉ số điện nước',
                  });
                }

                if (metersList.length > 0) {
                  const meterDetails = metersList.map((m: any) => {
                    const name = m.meter?.serviceName || m.meter?.name || 'Đồng hồ';
                    const unit = m.meter?.unit || '';
                    const curr =
                      m.currentReading?.value !== null && m.currentReading?.value !== undefined
                        ? Number(m.currentReading.value)
                        : null;
                    const prev =
                      m.previousReading?.value !== null && m.previousReading?.value !== undefined
                        ? Number(m.previousReading.value)
                        : null;
                    const consumption =
                      curr !== null && prev !== null ? Math.max(0, curr - prev) : null;
                    return {
                      meterName: name,
                      unit,
                      isRecordedThisMonth: curr !== null,
                      currentReading: curr,
                      previousReading: prev,
                      consumption,
                    };
                  });

                  const isAllRecorded = meterDetails.every((m: any) => m.isRecordedThisMonth);
                  const summary =
                    `Phòng ${room.roomNumber} tháng ${now.getMonth() + 1}/${now.getFullYear()}: ` +
                    meterDetails
                      .map(
                        (m: any) =>
                          `${m.meterName}: ${m.isRecordedThisMonth
                            ? `chỉ số mới ${m.currentReading} ${m.unit}${m.consumption !== null
                              ? ` (tiêu thụ ${m.consumption} ${m.unit})`
                              : ''
                            }`
                            : `chưa ghi chỉ số (chỉ số cũ: ${m.previousReading ?? 'chưa có'} ${m.unit})`
                          }`,
                      )
                      .join('; ');

                  return {
                    domain: 'METERS_READINGS',
                    roomNumber: room.roomNumber,
                    month: now.getMonth() + 1,
                    year: now.getFullYear(),
                    isRecorded: isAllRecorded,
                    meters: meterDetails,
                    targetRouteToken: routeToken,
                    summary,
                    guidance: {
                      businessRules: [
                        'Chỉ số tiêu thụ điện/nước = chỉ số mới (currentReading) - chỉ số cũ (previousReading).',
                        'Phòng chưa ghi: Phòng chưa có chỉ số mới trong tháng hiện tại.',
                      ],
                    },
                  };
                }
              }
            }

            const [mStatsRpc, activeContractsRpc] = await Promise.all([
              this.safeBoundedRpc<any>(
                this.billingClient,
                { cmd: ProviderBillingPatterns.METERS_DASHBOARD_STATS },
                { providerId },
                this.snapshotRpcTimeoutMs,
              ),
              this.safeBoundedRpc<any[]>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'ACTIVE', limit: 200 },
                this.snapshotRpcTimeoutMs,
              ),
            ]);

            if (mStatsRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'METERS_READINGS',
                'Ghi chỉ số điện nước (Billing Service)',
                '/provider/meter-reading',
              );
            }

            const mStats = mStatsRpc.data;
            const activeContracts = activeContractsRpc.data;

            const recordedRoomIds = Array.isArray(mStats?.recordedRoomIds)
              ? mStats.recordedRoomIds
              : [];

            const contractsList = Array.isArray(activeContracts)
              ? activeContracts
              : (activeContracts as any)?.data || [];

            const unrecordedRoomsList: string[] = [];
            for (const c of contractsList) {
              const rId = c.roomId;
              const rName = c.roomName || c.room?.roomNumber;
              if (rName && rId && !recordedRoomIds.includes(rId)) {
                if (!unrecordedRoomsList.includes(rName)) {
                  unrecordedRoomsList.push(rName);
                }
              }
            }

            const unrecordedCount = Math.max(
              0,
              Number(mStats?.totalMeters || 0) - Number(mStats?.recordedMeters || 0),
            );

            const routeToken = '[[ROUTE_METERS]]';
            if (vault) {
              vault.tokenToRoute.set(routeToken, {
                route: '/provider/meter-reading',
                title: 'Ghi chỉ số điện nước',
              });
            }

            return {
              domain: 'METERS_READINGS',
              totalMeters: Number(mStats?.totalMeters || 0),
              recordedMeters: Number(mStats?.recordedMeters || 0),
              unrecordedMeters: unrecordedCount,
              unrecordedRooms: unrecordedRoomsList,
              unrecordedRoomsCount: unrecordedRoomsList.length,
              targetRouteToken: routeToken,
              summary:
                unrecordedRoomsList.length > 0
                  ? `Có ${unrecordedCount} đồng hồ chưa ghi điện nước trong tháng này, thuộc các phòng: ${unrecordedRoomsList.join(', ')}.`
                  : unrecordedCount > 0
                    ? `Có ${unrecordedCount} đồng hồ chưa ghi điện nước trong tháng này.`
                    : 'Toàn bộ các phòng và đồng hồ đã được ghi chỉ số đầy đủ trong tháng này.',
              guidance: {
                businessRules: [
                  'unrecordedRooms: Danh sách các phòng chưa ghi chỉ số đồng hồ trong kỳ này.',
                  'unrecordedMeters: Tổng số lượng đồng hồ chưa được ghi chỉ số.',
                ],
              },
            };
          }

          case 'VIOLATIONS_DISPUTES': {
            if (queryType === 'STATISTICS') {
              const effectiveStatus = statusFilter || 'REPORTED';
              const [countRpc, byMeCountRpc, againstMeCountRpc, recentViolationsRpc] = await Promise.all([
                this.safeBoundedRpc<number>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
                  { providerId, status: effectiveStatus, ...(actorId ? { actorId } : {}) },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<number>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
                  { providerId, status: effectiveStatus, type: 'REPORTED_BY_ME', ...(actorId ? { actorId } : {}) },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<number>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.VIOLATIONS_COUNT },
                  { providerId, status: effectiveStatus, type: 'REPORTED_AGAINST_ME', ...(actorId ? { actorId } : {}) },
                  this.snapshotRpcTimeoutMs,
                ),
                this.safeBoundedRpc<any[]>(
                  this.contractClient,
                  { cmd: ProviderContractPatterns.VIOLATIONS_SEARCH },
                  { providerId, query: '', limit: 20, ...(actorId ? { actorId } : {}) },
                  this.snapshotRpcTimeoutMs,
                ),
              ]);

              if (countRpc.isUnavailable && recentViolationsRpc.isUnavailable) {
                return this.createServiceUnavailableResponse(
                  'VIOLATIONS_DISPUTES',
                  'Theo dõi vi phạm & khiếu nại (Contract Service)',
                  '/provider/violations',
                );
              }

              const count = Number(countRpc.data || 0);
              const recentViolations = recentViolationsRpc.data || [];
              const rawList = (Array.isArray(recentViolations) ? recentViolations : []).filter(
                (v: any) => !statusFilter || v.status === statusFilter,
              );
              const violCustomerIds = rawList
                .map((v: any) => v.contract?.customerId || v.customerId)
                .filter(Boolean);
              const violCustomerNames = await this.resolveCustomerNames(violCustomerIds, 2500);

              const violItems = rawList.slice(0, 10).map((v: any, idx: number) => {
                const routeToken = `[[ROUTE_VIOL_${idx + 1}]]`;
                const tenantToken = `[[TENANT_VIOL_${idx + 1}]]`;
                const custId = v.contract?.customerId || v.customerId;
                const realCustName =
                  v.customerName ||
                  violCustomerNames.get(custId) ||
                  `Khách vi phạm #${idx + 1}`;
                const contractCode = v.contract?.contractNumber || '';

                if (vault) {
                  vault.tokenToRoute.set(routeToken, {
                    route: '/provider/violations?status=REPORTED',
                    title: `Vi phạm${contractCode ? ' HĐ ' + contractCode : ''}`.trim(),
                  });
                  vault.tokenToName.set(tenantToken, realCustName);
                }
                const actionObj =
                  Array.isArray(v.actions) && v.actions.length > 0 ? v.actions[0] : undefined;
                const actionType = actionObj?.actionType;
                const fineAmount =
                  actionObj?.amount !== null && actionObj?.amount !== undefined
                    ? Number(actionObj.amount)
                    : undefined;
                const ruleName = v.violationRule?.name;
                const hasAppeal = Array.isArray(v.appeals) && v.appeals.length > 0;
                const appealStatus = hasAppeal ? v.appeals[0]?.status : undefined;

                const isCustomerViolation = classifyViolationDirection(v, actorId);
                const violatorParty = isCustomerViolation ? 'CUSTOMER' : 'PROVIDER';
                const direction = isCustomerViolation
                  ? 'CUSTOMER_VIOLATION'
                  : 'COMPLAINT_AGAINST_PROVIDER';

                const cleanDesc = (v.description || 'Vi phạm hợp đồng')
                  .split(/\.\s+(?:Căn cứ|Hệ thống)/i)[0]
                  .trim();
                return {
                  id: v.id ? String(v.id).slice(0, 8) : undefined,
                  status: v.status || 'REPORTED',
                  contractNumber: contractCode || undefined,
                  ruleName,
                  actionType,
                  fineAmount,
                  hasAppeal,
                  appealStatus,
                  tenantRef: tenantToken,
                  violatorParty,
                  direction,
                  description: vault
                    ? tokenizePiiWithVault(cleanDesc, vault)
                    : this.scrubPiiFromText(cleanDesc),
                  targetRouteToken: routeToken,
                };
              });

              const customerViolations = violItems.filter(
                (i: any) => i.violatorParty === 'CUSTOMER',
              );
              const providerComplaints = violItems.filter(
                (i: any) => i.violatorParty === 'PROVIDER',
              );

              const hasByMeCount =
                byMeCountRpc.data !== null &&
                byMeCountRpc.data !== undefined &&
                (Number(byMeCountRpc.data) > 0 || customerViolations.length === 0);
              const hasAgainstMeCount =
                againstMeCountRpc.data !== null &&
                againstMeCountRpc.data !== undefined &&
                (Number(againstMeCountRpc.data) > 0 || providerComplaints.length === 0);
              const accurateCustomerCount = hasByMeCount
                ? Number(byMeCountRpc.data)
                : customerViolations.length;
              const accurateProviderComplaintsCount = hasAgainstMeCount
                ? Number(againstMeCountRpc.data)
                : providerComplaints.length;

              const reportTypeArg = args?.filters?.reportType || args?.type;
              const isProviderReportQuery =
                reportTypeArg === 'REPORTED_AGAINST_ME' ||
                /(?:tôi\s*(?:đang\s*|có\s*)?bị|tôi\s*có\s*(?:bao nhiêu\s*)?(?:báo cáo|khiếu nại)|nhà cung cấp\s*bị|khiếu nại\s*(?:về|nhắm vào|cho)\s*tôi|báo cáo\s*(?:về|nhắm vào)\s*tôi|bị\s*báo cáo|tôi\s*bị|bị\s*(?:bao nhiêu|khách)\s*báo cáo|bị\s*khách\s*(?:khiếu nại|tố cáo|phản ánh)|phản ánh\s*về\s*tôi|có\s*ai\s*báo cáo\s*tôi)/i.test(
                  effectiveQuery,
                );

              const isCustomerViolationQuery =
                reportTypeArg === 'REPORTED_BY_ME' ||
                /(?:khách(?:\s*hàng)?\s*(?:nào|đang|có|vi phạm)|vi phạm\s*(?:của|do)\s*khách|ai\s*vi phạm|khách\s*nào|có\s*bao\s*nhiêu\s*khách\s*vi\s*phạm)/i.test(
                  effectiveQuery,
                );

              let statSummary = '';
              let itemsToReturn = violItems;
              let reportedTotal = count || violItems.length;
              let targetRoute = '/provider/violations?status=REPORTED';

              if (isProviderReportQuery) {
                itemsToReturn = providerComplaints;
                reportedTotal = accurateProviderComplaintsCount;
                statSummary =
                  reportedTotal > 0
                    ? `Bạn hiện đang có ${reportedTotal} khiếu nại/báo cáo từ khách hàng: ` +
                    providerComplaints
                      .map(
                        (i: any) =>
                          `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''} khiếu nại về: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                      )
                      .join('; ')
                    : 'Bạn hiện không bị bất kỳ báo cáo hay khiếu nại nào từ khách hàng.';
                targetRoute = '/provider/violations?type=REPORTED_AGAINST_ME';
              } else if (isCustomerViolationQuery) {
                itemsToReturn = customerViolations;
                reportedTotal = accurateCustomerCount;
                statSummary =
                  reportedTotal > 0
                    ? `Có ${reportedTotal} khách hàng có vi phạm quy định: ` +
                    customerViolations
                      .map(
                        (i: any) =>
                          `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''}: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                      )
                      .join('; ')
                    : 'Hiện không có khách hàng nào có vi phạm quy định.';
                targetRoute = '/provider/violations?type=REPORTED_BY_ME';
              } else if (count === 0 && violItems.length === 0) {
                reportedTotal = 0;
                statSummary = 'Hiện không có vi phạm hay khiếu nại nào cần xử lý.';
              } else {
                reportedTotal = accurateCustomerCount + accurateProviderComplaintsCount || count || violItems.length;
                const parts: string[] = [];
                if (accurateCustomerCount > 0 || customerViolations.length > 0) {
                  parts.push(
                    `Có ${accurateCustomerCount} khách hàng có vi phạm: ` +
                    customerViolations
                      .map(
                        (i: any) =>
                          `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''
                          }: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                      )
                      .join('; '),
                  );
                }
                if (accurateProviderComplaintsCount > 0 || providerComplaints.length > 0) {
                  parts.push(
                    `Bạn hiện đang có ${accurateProviderComplaintsCount} khiếu nại/báo cáo từ khách hàng: ` +
                    providerComplaints
                      .map(
                        (i: any) =>
                          `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''
                          } khiếu nại về: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                      )
                      .join('; '),
                  );
                }
                statSummary = parts.join('. ') || `Có ${count} vi phạm cần xử lý.`;
              }

              const totalFinesVnd = customerViolations.reduce(
                (acc: number, v: any) => acc + (Number(v.fineAmount) || 0),
                0,
              );
              const ruleCounts = new Map<string, number>();
              for (const v of customerViolations) {
                const rName = v.ruleName || 'Vi phạm quy định';
                ruleCounts.set(rName, (ruleCounts.get(rName) || 0) + 1);
              }
              const rankedRules = Array.from(ruleCounts.entries())
                .map(([rule, count]) => ({ rule, count }))
                .sort((a, b) => b.count - a.count);
              const mostCommonViolationRule = rankedRules[0]?.rule;

              return {
                domain: 'VIOLATIONS_DISPUTES',
                totalViolations: reportedTotal,
                violationsCount: reportedTotal,
                customerViolationsCount: isProviderReportQuery ? 0 : accurateCustomerCount,
                providerComplaintsCount: isCustomerViolationQuery ? 0 : accurateProviderComplaintsCount,
                customerViolations: isProviderReportQuery ? undefined : customerViolations,
                providerComplaints: isCustomerViolationQuery ? undefined : providerComplaints,
                totalFinesVnd: isProviderReportQuery ? 0 : totalFinesVnd,
                mostCommonViolationRule: isProviderReportQuery ? undefined : mostCommonViolationRule,
                status: effectiveStatus,
                items: itemsToReturn,
                count: reportedTotal,
                summary: statSummary,
                targetRoute,
                guidance: {
                  distinction:
                    'customerViolations là vi phạm do khách hàng gây ra (customerViolationsCount). providerComplaints là khiếu nại/báo cáo từ khách hàng nhắm vào Bạn (providerComplaintsCount).',
                  answeringRules: [
                    isProviderReportQuery
                      ? `Người hỏi xưng 'Tôi' chính là Bạn (Provider). Hiện tại Bạn CHỈ CÓ ${accurateProviderComplaintsCount} báo cáo/khiếu nại từ khách hàng nhắm vào Bạn. BẮT BUỘC trả lời có ${accurateProviderComplaintsCount} báo cáo. TUYỆT ĐỐI không tính các vi phạm do khách hàng gây ra vào đây.`
                      : isCustomerViolationQuery
                        ? `Hiện tại có ĐÚNG ${accurateCustomerCount} khách hàng có vi phạm quy định. BẮT BUỘC trả lời có ${accurateCustomerCount} khách hàng vi phạm. TUYỆT ĐỐI không tính khiếu nại của khách nhắm vào Bạn thành vi phạm của khách.`
                        : 'Phân định rõ vi phạm do khách hàng gây ra vs phản ánh/khiếu nại của khách nhắm vào Bạn.',
                  ],
                },
              };
            }

            const violListRpc = await this.safeBoundedRpc<any[]>(
              this.contractClient,
              { cmd: ProviderContractPatterns.VIOLATIONS_SEARCH },
              { providerId, query: keyword || '', ...(actorId ? { actorId } : {}) },
              this.snapshotRpcTimeoutMs,
            );

            if (violListRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'VIOLATIONS_DISPUTES',
                'Theo dõi vi phạm & khiếu nại (Contract Service)',
                '/provider/violations',
              );
            }

            const violList = violListRpc.data || [];
            const rawList = Array.isArray(violList) ? violList : [];
            const violCustomerIds = rawList
              .map((v: any) => v.contract?.customerId || v.customerId)
              .filter(Boolean);
            const violCustomerNames = await this.resolveCustomerNames(violCustomerIds, 2500);

            const items = rawList.slice(0, 10).map((v: any, idx: number) => {
              const routeToken = `[[ROUTE_VIOL_${idx + 1}]]`;
              const tenantToken = `[[TENANT_VIOL_${idx + 1}]]`;
              const custId = v.contract?.customerId || v.customerId;
              const realCustName =
                v.customerName ||
                violCustomerNames.get(custId) ||
                `Khách vi phạm #${idx + 1}`;
              const contractCode = v.contract?.contractNumber || '';

              if (vault) {
                vault.tokenToRoute.set(routeToken, {
                  route: '/provider/violations?status=REPORTED',
                  title: `Vi phạm${contractCode ? ' HĐ ' + contractCode : ''}`.trim(),
                });
                vault.tokenToName.set(tenantToken, realCustName);
              }

              const actionObj =
                Array.isArray(v.actions) && v.actions.length > 0 ? v.actions[0] : undefined;
              const actionType = actionObj?.actionType;
              const fineAmount =
                actionObj?.amount !== null && actionObj?.amount !== undefined
                  ? Number(actionObj.amount)
                  : undefined;
              const ruleName = v.violationRule?.name;
              const hasAppeal = Array.isArray(v.appeals) && v.appeals.length > 0;
              const appealStatus = hasAppeal ? v.appeals[0]?.status : undefined;

              const isCustomerViolation = classifyViolationDirection(v, actorId);
              const violatorParty = isCustomerViolation ? 'CUSTOMER' : 'PROVIDER';
              const direction = isCustomerViolation
                ? 'CUSTOMER_VIOLATION'
                : 'COMPLAINT_AGAINST_PROVIDER';

              const cleanDesc = (v.description || 'Vi phạm hợp đồng')
                .split(/\.\s+(?:Căn cứ|Hệ thống)/i)[0]
                .trim();
              return {
                id: v.id ? String(v.id).slice(0, 8) : undefined,
                status: v.status || 'REPORTED',
                contractNumber: contractCode || undefined,
                ruleName,
                actionType,
                fineAmount,
                hasAppeal,
                appealStatus,
                tenantRef: tenantToken,
                violatorParty,
                direction,
                description: vault
                  ? tokenizePiiWithVault(cleanDesc, vault)
                  : this.scrubPiiFromText(cleanDesc),
                targetRouteToken: routeToken,
              };
            });

            const customerViolations = items.filter(
              (i: any) => i.violatorParty === 'CUSTOMER',
            );
            const providerComplaints = items.filter(
              (i: any) => i.violatorParty === 'PROVIDER',
            );

            const reportTypeArg = args?.filters?.reportType || args?.type;
            const isProviderReportQuery =
              reportTypeArg === 'REPORTED_AGAINST_ME' ||
              /(?:tôi\s*(?:đang\s*|có\s*)?bị|tôi\s*có\s*(?:bao nhiêu\s*)?(?:báo cáo|khiếu nại)|nhà cung cấp\s*bị|khiếu nại\s*(?:về|nhắm vào|cho)\s*tôi|báo cáo\s*(?:về|nhắm vào)\s*tôi|bị\s*báo cáo|tôi\s*bị|bị\s*(?:bao nhiêu|khách)\s*báo cáo|bị\s*khách\s*(?:khiếu nại|tố cáo|phản ánh)|phản ánh\s*về\s*tôi|có\s*ai\s*báo cáo\s*tôi)/i.test(
                effectiveQuery,
              );

            const isCustomerViolationQuery =
              reportTypeArg === 'REPORTED_BY_ME' ||
              /(?:khách(?:\s*hàng)?\s*(?:nào|đang|có|vi phạm)|vi phạm\s*(?:của|do)\s*khách|ai\s*vi phạm|khách\s*nào|có\s*bao\s*nhiêu\s*khách\s*vi\s*phạm)/i.test(
                effectiveQuery,
              );

            let summary = '';
            let itemsToReturn = items;
            let targetRoute = '/provider/violations?status=REPORTED';

            if (isProviderReportQuery) {
              itemsToReturn = providerComplaints;
              summary =
                providerComplaints.length > 0
                  ? `Bạn hiện đang có ${providerComplaints.length} khiếu nại/báo cáo từ khách hàng: ` +
                  providerComplaints
                    .map(
                      (i: any) =>
                        `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''} khiếu nại về: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                    )
                    .join('; ')
                  : 'Bạn hiện không bị bất kỳ báo cáo hay khiếu nại nào từ khách hàng.';
              targetRoute = '/provider/violations?type=REPORTED_AGAINST_ME';
            } else if (isCustomerViolationQuery) {
              itemsToReturn = customerViolations;
              summary =
                customerViolations.length > 0
                  ? `Có ${customerViolations.length} khách hàng có vi phạm quy định: ` +
                  customerViolations
                    .map(
                      (i: any) =>
                        `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''}: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                    )
                    .join('; ')
                  : 'Hiện không có khách hàng nào có vi phạm quy định.';
              targetRoute = '/provider/violations?type=REPORTED_BY_ME';
            } else if (items.length === 0) {
              summary = 'Khách hàng hoàn toàn không có ghi nhận vi phạm hay khiếu nại nào trên hệ thống.';
            } else {
              const parts: string[] = [];
              if (customerViolations.length > 0) {
                parts.push(
                  `Có ${customerViolations.length} khách hàng có vi phạm: ` +
                  customerViolations
                    .map(
                      (i: any) =>
                        `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''
                        }: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                    )
                    .join('; '),
                );
              }
              if (providerComplaints.length > 0) {
                parts.push(
                  `Bạn hiện đang có ${providerComplaints.length} khiếu nại/báo cáo từ khách hàng: ` +
                  providerComplaints
                    .map(
                      (i: any) =>
                        `khách ${i.tenantRef}${i.contractNumber ? ` (HĐ ${i.contractNumber})` : ''
                        } khiếu nại về: ${i.ruleName ? `${i.ruleName} - ` : ''}${i.description}`,
                    )
                    .join('; '),
                );
              }
              summary = parts.join('. ') || `Có ${items.length} ghi nhận vi phạm trên hệ thống.`;
            }

            return {
              domain: 'VIOLATIONS_DISPUTES',
              count: itemsToReturn.length,
              totalViolations: itemsToReturn.length,
              violationsCount: itemsToReturn.length,
              customerViolationsCount: isProviderReportQuery ? 0 : customerViolations.length,
              providerComplaintsCount: isCustomerViolationQuery ? 0 : providerComplaints.length,
              hasViolations: itemsToReturn.length > 0,
              customerViolations: isProviderReportQuery ? undefined : customerViolations,
              providerComplaints: isCustomerViolationQuery ? undefined : providerComplaints,
              verifiedStatus:
                itemsToReturn.length === 0 ? 'HOAN_TOAN_KHONG_CO_VI_PHAM' : 'CO_GHI_NHAN_VI_PHAM',
              summary,
              items: itemsToReturn,
              targetRoute,
              guidance: {
                distinction:
                  'customerViolations là vi phạm do khách hàng gây ra (customerViolationsCount). providerComplaints là khiếu nại/báo cáo từ khách hàng nhắm vào Bạn (providerComplaintsCount).',
                answeringRules: [
                  isProviderReportQuery
                    ? `Người hỏi xưng 'Tôi' chính là Bạn (Provider). Hiện tại Bạn CHỈ CÓ ${providerComplaints.length} báo cáo/khiếu nại từ khách hàng nhắm vào Bạn. BẮT BUỘC trả lời có ${providerComplaints.length} báo cáo. TUYỆT ĐỐI không tính các vi phạm do khách hàng gây ra vào đây và TUYỆT ĐỐI không trả lời 5 vi phạm.`
                    : isCustomerViolationQuery
                      ? `Hiện tại có ĐÚNG ${customerViolations.length} khách hàng có vi phạm quy định. BẮT BUỘC trả lời có ${customerViolations.length} khách hàng vi phạm. TUYỆT ĐỐI không tính khiếu nại của khách nhắm vào Bạn thành vi phạm của khách và không gộp thành 5 vi phạm.`
                      : 'Phân định rõ vi phạm do khách hàng gây ra vs phản ánh/khiếu nại của khách nhắm vào Bạn.',
                ],
              },
            };
          }

          case 'CUSTOMERS_BLACKLIST': {
            const restrictionsRpc = await this.safeBoundedRpc<any[]>(
              this.contractClient,
              { cmd: ProviderContractPatterns.RESTRICTIONS_FIND },
              { providerId, status: statusFilter || 'ACTIVE' },
              this.snapshotRpcTimeoutMs,
            );

            if (restrictionsRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'CUSTOMERS_BLACKLIST',
                'Hạn chế & Danh sách đen (Contract Service)',
                '/provider/customers?tab=blacklist',
              );
            }

            const rawRestrictions = Array.isArray(restrictionsRpc.data) ? restrictionsRpc.data : [];
            let filteredRestrictions = rawRestrictions;

            if (keyword) {
              const normKw = normalizeVietnamese(keyword);
              filteredRestrictions = rawRestrictions.filter((r: any) => {
                const nameMatch = normalizeVietnamese(r.customerName || '').includes(normKw);
                const phoneMatch = (r.customerPhone || '').includes(keyword.trim());
                const reasonMatch = normalizeVietnamese(r.reason || '').includes(normKw);
                return nameMatch || phoneMatch || reasonMatch;
              });
            }

            const items = filteredRestrictions.slice(0, 10).map((r: any, idx: number) => {
              const custToken = `[[TENANT_REST_${idx + 1}]]`;
              const routeToken = `[[ROUTE_BLACKLIST_${idx + 1}]]`;
              const realName =
                r.customerName || r.customer?.name || `Khách hạn chế #${idx + 1}`;

              if (vault) {
                vault.tokenToName.set(custToken, realName);
                vault.tokenToRoute.set(routeToken, {
                  route: '/provider/customers?tab=blacklist',
                  title: 'Xem danh sách đen',
                });
              }

              return {
                tenantRef: custToken,
                reason: vault
                  ? tokenizePiiWithVault(r.reason || 'Vi phạm điều khoản', vault)
                  : this.scrubPiiFromText(r.reason || 'Vi phạm điều khoản'),
                status: r.status || 'ACTIVE',
                startAt: r.startAt ? new Date(r.startAt).toLocaleDateString('vi-VN') : null,
                targetRouteToken: routeToken,
              };
            });

            const summary =
              items.length > 0
                ? `Có ${items.length} khách hàng trong danh sách đen/hạn chế: ` +
                items.map((i: any) => `khách ${i.tenantRef} (lý do: ${i.reason})`).join('; ')
                : 'Hiện không có khách hàng nào trong danh sách đen.';

            return {
              domain: 'CUSTOMERS_BLACKLIST',
              count: items.length,
              isBlacklisted: items.length > 0,
              items,
              summary,
              guidance: {
                businessRules: [
                  'Danh sách hạn chế / blacklist gồm khách hàng có vi phạm nghiêm trọng hoặc nợ tiền kéo dài.',
                  'Trạng thái ACTIVE là đang bị hạn chế dịch vụ.',
                ],
              },
            };
          }

          case 'SERVICES_CATALOG': {
            const [svcRpc, activeContractsRpc] = await Promise.all([
              this.safeBoundedRpc<any>(
                this.catalogClient,
                { cmd: CatalogPatterns.SERVICES_FIND },
                { providerId, search: keyword || undefined, limit: 50 },
                this.snapshotRpcTimeoutMs,
              ),
              this.safeBoundedRpc<any>(
                this.contractClient,
                { cmd: ProviderContractPatterns.FIND },
                { providerId, status: 'ACTIVE', limit: 100 },
                this.snapshotRpcTimeoutMs,
              ),
            ]);

            if (svcRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'SERVICES_CATALOG',
                'Gói dịch vụ & Bảng giá (Catalog Service)',
                '/provider/catalog',
              );
            }

            const svcRes = svcRpc.data;
            const list = Array.isArray(svcRes) ? svcRes : svcRes?.data || [];
            const activeContracts = Array.isArray(activeContractsRpc?.data)
              ? activeContractsRpc.data
              : activeContractsRpc?.data?.data || [];

            const isPopularityIntent =
              /(?:nhiều người dùng|nhiều khách|phổ biến|đăng ký nhiều|dùng nhiều|ưa chuộng|top|thống kê.*dịch vụ|dịch vụ nào)/i.test(
                effectiveQuery,
              );

            const items = list.map((s: any, idx: number) => {
              const routeToken = `[[ROUTE_SVC_${idx + 1}]]`;
              if (vault) {
                vault.tokenToRoute.set(routeToken, {
                  route: `/provider/catalog?search=${encodeURIComponent(s.name || '')}`,
                  title: `Dịch vụ ${s.name || ''}`,
                });
              }

              // Extract all price IDs associated with this service
              const sPriceIds = new Set(
                (Array.isArray(s.prices) ? s.prices : [])
                  .map((p: any) => p.id)
                  .filter(Boolean),
              );

              const normSvcName = normalizeVietnamese(s.name || '');

              // Cross-reference with active contracts to calculate user count & contracts count
              const matchedContracts = activeContracts.filter((c: any) => {
                const cServices = Array.isArray(c.services) ? c.services : [];
                // 1. Direct match by servicePriceId
                const priceMatch = cServices.some(
                  (cs: any) => cs.servicePriceId && sPriceIds.has(cs.servicePriceId),
                );
                if (priceMatch) return true;
                // 2. Name-based match (enriched contracts contain serviceName)
                const nameMatch = cServices.some((cs: any) => {
                  if (!cs.serviceName) return false;
                  const normCsName = normalizeVietnamese(cs.serviceName);
                  return (
                    normCsName.includes(normSvcName) || normSvcName.includes(normCsName)
                  );
                });
                if (nameMatch) return true;
                // 3. Fallback for Property Managers: Housing service covers all contracts with a room
                if (
                  c.roomId &&
                  /(?:thuê phòng|căn hộ|phòng trọ|cho thuê bđs)/i.test(s.name || '')
                ) {
                  return true;
                }
                return false;
              });

              const uniqueCustIds = new Set(
                matchedContracts.map((c: any) => c.customerId).filter(Boolean),
              );
              const userCount = uniqueCustIds.size || matchedContracts.length;
              const contractsCount = matchedContracts.length;
              const rawPrice = s.prices?.[0]?.price ?? s.price ?? 0;

              return {
                name: s.name,
                category: s.category?.name || s.category,
                price: Number(rawPrice),
                unit: s.prices?.[0]?.unit || 'tháng',
                status: s.status || 'ACTIVE',
                userCount,
                activeContractsCount: contractsCount,
                targetRouteToken: routeToken,
              };
            });

            // Sort by user count descending so the most popular services are first
            const sortedItems = [...items].sort((a, b) => b.userCount - a.userCount);
            const maxUsers = sortedItems.length > 0 ? sortedItems[0].userCount : 0;
            const topServices = sortedItems.filter(
              (i: any) => i.userCount === maxUsers && maxUsers > 0,
            );
            const isTie = topServices.length > 1;
            const leadingService = sortedItems[0];

            let summary = '';
            if (sortedItems.length === 0) {
              summary = 'Không tìm thấy gói dịch vụ nào phù hợp.';
            } else if (isPopularityIntent || queryType === 'STATISTICS') {
              if (maxUsers === 0) {
                summary =
                  `Bạn hiện có ${sortedItems.length} gói dịch vụ trong danh mục: ` +
                  sortedItems
                    .map((s: any) => `${s.name} (giá ${s.price.toLocaleString('vi-VN')} đ)`)
                    .join('; ') +
                  '. Hiện tại chưa có hợp đồng nào đang kích hoạt các dịch vụ này.';
              } else if (isTie) {
                summary =
                  `Hiện tại cả ${topServices.length} dịch vụ đang hoạt động của bạn gồm: ${topServices.map((s: any) => `'${s.name}'`).join(', ')} đều có số lượng người dùng cao nhất và bằng nhau, với ${maxUsers} khách hàng đang sử dụng trên ${topServices[0]?.activeContractsCount || maxUsers} hợp đồng đang có hiệu lực. Thống kê chi tiết: ` +
                  sortedItems
                    .map(
                      (s: any) =>
                        `${s.name}: ${s.userCount} người dùng (${s.activeContractsCount} hợp đồng)`,
                    )
                    .join('; ') +
                  '.';
              } else {
                summary =
                  `Dịch vụ có nhiều người dùng nhất hiện tại là '${leadingService.name}' với ${leadingService.userCount} khách hàng đang sử dụng trên ${leadingService.activeContractsCount} hợp đồng đang có hiệu lực. Thống kê chi tiết các dịch vụ: ` +
                  sortedItems
                    .map(
                      (s: any) =>
                        `${s.name}: ${s.userCount} người dùng (${s.activeContractsCount} hợp đồng)`,
                    )
                    .join('; ') +
                  '.';
              }
            } else {
              summary =
                `Tìm thấy ${sortedItems.length} gói dịch vụ: ` +
                sortedItems
                  .map(
                    (s: any) =>
                      `${s.name} (giá ${s.price.toLocaleString('vi-VN')} đ, ${s.userCount} người dùng)`,
                  )
                  .join('; ') +
                '.';
              if (maxUsers > 0) {
                if (isTie) {
                  summary += ` Cả ${topServices.length} dịch vụ đều có lượng người dùng cao nhất (${maxUsers} khách hàng).`;
                } else {
                  summary += ` Dịch vụ nhiều người dùng nhất là '${leadingService.name}' (${leadingService.userCount} khách hàng).`;
                }
              }
            }

            return {
              domain: 'SERVICES_CATALOG',
              count: sortedItems.length,
              totalServices: sortedItems.length,
              mostPopularService: leadingService?.name,
              mostPopularServices: topServices.map((s: any) => s.name),
              highestUserCount: maxUsers,
              isTie,
              items: sortedItems.slice(0, 10),
              ranking: sortedItems.map((s: any, idx: number) => ({
                rank: idx + 1,
                name: s.name,
                userCount: s.userCount,
                activeContractsCount: s.activeContractsCount,
                price: s.price,
              })),
              summary,
              guidance: {
                businessRules: [
                  'userCount: Số lượng khách hàng thực tế đang sử dụng dịch vụ trên các hợp đồng đang có hiệu lực (ACTIVE).',
                  'activeContractsCount: Số lượng hợp đồng đang có hiệu lực có bao gồm dịch vụ này.',
                  'isTie: Khi các dịch vụ có cùng số lượng người dùng cao nhất.',
                ],
                answeringRules: [
                  isTie
                    ? `Người dùng hỏi về dịch vụ có nhiều người dùng nhất hoặc thống kê dịch vụ. Cả ${topServices.length} dịch vụ của bạn (${topServices.map((s: any) => `'${s.name}'`).join(', ')}) ĐỀU CÓ CÙNG ${maxUsers} KHÁCH HÀNG sử dụng (trên ${topServices[0]?.activeContractsCount || maxUsers} hợp đồng đang có hiệu lực). BẮT BUỘC trả lời rõ: Cả ${topServices.length} dịch vụ đều có số lượng người dùng cao nhất và bằng nhau (${maxUsers} người dùng). Nêu rõ tên và số lượng từng dịch vụ. TUYỆT ĐỐI KHÔNG trả lời là 'dữ liệu hiện tại chưa thống kê chi tiết'.`
                    : leadingService && leadingService.userCount > 0
                      ? `Người dùng hỏi về dịch vụ có nhiều người dùng nhất hoặc thống kê dịch vụ. BẮT BUỘC nêu rõ dịch vụ '${leadingService.name}' có nhiều người dùng nhất với ${leadingService.userCount} khách hàng trên ${leadingService.activeContractsCount} hợp đồng đang có hiệu lực. Nêu đầy đủ số lượng người dùng của các dịch vụ còn lại. TUYỆT ĐỐI KHÔNG trả lời là 'dữ liệu hiện tại chưa thống kê chi tiết'.`
                      : 'Nêu rõ tên các dịch vụ, đơn giá và số lượng người dùng thực tế từ bảng ranking.',
                ],
              },
            };
          }

          case 'FINANCIAL_REVENUE': {
            const [statsRpc, growthRpc] = await Promise.all([
              this.safeBoundedRpc<any>(
                this.billingClient,
                { cmd: ProviderBillingPatterns.INVOICES_DASHBOARD_STATS },
                { providerId },
                this.snapshotRpcTimeoutMs,
              ),
              this.safeBoundedRpc<Array<{ month: string; total: number }>>(
                this.billingClient,
                { cmd: ProviderBillingPatterns.INVOICES_REVENUE_GROWTH },
                { providerId },
                this.snapshotRpcTimeoutMs,
              ),
            ]);

            if (statsRpc.isUnavailable) {
              return this.createServiceUnavailableResponse(
                'FINANCIAL_REVENUE',
                'Báo cáo doanh thu & Tài chính (Billing Service)',
                providerType === 'EXTERNAL_SERVICE'
                  ? '/provider/billing'
                  : '/provider/revenue',
              );
            }

            const stats = statsRpc.data;
            const routeToken = '[[ROUTE_REVENUE]]';
            if (vault) {
              vault.tokenToRoute.set(routeToken, {
                route:
                  providerType === 'EXTERNAL_SERVICE'
                    ? '/provider/billing'
                    : '/provider/revenue',
                title: 'Báo cáo doanh thu',
              });
            }

            const allTime = Number(stats?.allTimeRevenue ?? stats?.allTimePaidRevenue ?? 0);
            const allTimePaid = Number(stats?.allTimePaidRevenue || 0);
            const rev = Number(stats?.monthlyRevenue || 0);
            const unpaid = Number(stats?.unpaidRevenue || 0);
            const availableBalance = Number(stats?.availableBalance || 0);
            const totalInvoices = Number(stats?.totalInvoicesCount || 0);
            const paidInvoices = Number(stats?.paidInvoicesCount || 0);
            const unpaidInvoices = Number(stats?.unpaidInvoicesCount || 0);
            const trend6Months = Array.isArray(growthRpc.data) ? growthRpc.data : [];
            const previousMonthRevenueVnd =
              trend6Months.length >= 2
                ? Number(trend6Months[trend6Months.length - 2]?.total || 0)
                : trend6Months.length === 1
                  ? Number(trend6Months[0]?.total || 0)
                  : undefined;
            const currentPaidMonthVnd =
              trend6Months.length >= 1
                ? Number(trend6Months[trend6Months.length - 1]?.total || 0)
                : undefined;
            const monthlyDeltaAmountVnd =
              previousMonthRevenueVnd !== undefined && currentPaidMonthVnd !== undefined
                ? currentPaidMonthVnd - previousMonthRevenueVnd
                : undefined;
            const monthlyDeltaPercent =
              previousMonthRevenueVnd !== undefined && monthlyDeltaAmountVnd !== undefined
                ? previousMonthRevenueVnd > 0
                  ? Number(((monthlyDeltaAmountVnd / previousMonthRevenueVnd) * 100).toFixed(2))
                  : (currentPaidMonthVnd || 0) > 0
                    ? 100
                    : 0
                : undefined;

            const timeRangeArg = args?.filters?.timeRange;
            const isAllTimeIntent =
              timeRangeArg === 'ALL_TIME' ||
              /(?:tổng doanh thu|từ đầu đến hiện tại|từ trước đến nay|lũy kế|toàn bộ doanh thu|tổng thu nhập|từ đầu|tổng cộng|toàn thời gian|doanh nghiệp từ đầu)/i.test(
                effectiveQuery,
              );
            const isMonthlyIntent =
              timeRangeArg === 'THIS_MONTH' ||
              /(?:doanh thu tháng|tháng này|hàng tháng|doanh thu tháng hiện tại)/i.test(
                effectiveQuery,
              );

            let summary = '';
            if (isAllTimeIntent) {
              summary = `Tổng doanh thu từ đầu đến hiện tại của bạn là ${allTime.toLocaleString('vi-VN')} đ (trong đó số tiền thực thu đã thanh toán là ${allTimePaid.toLocaleString('vi-VN')} đ qua ${paidInvoices} hóa đơn, số tiền còn nợ/chưa thu là ${unpaid.toLocaleString('vi-VN')} đ qua ${unpaidInvoices} hóa đơn). Doanh thu riêng trong tháng này là ${rev.toLocaleString('vi-VN')} đ.`;
            } else if (isMonthlyIntent) {
              summary = `Doanh thu tháng này của bạn là ${rev.toLocaleString('vi-VN')} đ, số tiền chưa thu/còn nợ là ${unpaid.toLocaleString('vi-VN')} đ (${unpaidInvoices} hóa đơn). Tổng doanh thu lũy kế từ trước đến nay là ${allTime.toLocaleString('vi-VN')} đ.`;
            } else {
              summary = `Tổng doanh thu từ đầu đến hiện tại của bạn là ${allTime.toLocaleString('vi-VN')} đ (trong đó đã thu ${allTimePaid.toLocaleString('vi-VN')} đ qua ${paidInvoices} hóa đơn). Doanh thu tháng này là ${rev.toLocaleString('vi-VN')} đ, số tiền chưa thu/còn nợ là ${unpaid.toLocaleString('vi-VN')} đ (${unpaidInvoices} hóa đơn).`;
            }
            if (availableBalance > 0) {
              summary += ` Số dư khả dụng hiện tại là ${availableBalance.toLocaleString('vi-VN')} đ.`;
            }

            const collectionRatePercent =
              allTime > 0 ? Number(((allTimePaid / allTime) * 100).toFixed(1)) : 0;

            return {
              domain: 'FINANCIAL_REVENUE',
              primaryRequestedMetric: isAllTimeIntent
                ? 'TỔNG DOANH THU TỪ ĐẦU ĐẾN HIỆN TẠI'
                : isMonthlyIntent
                  ? 'DOANH THU THÁNG NÀY'
                  : 'TỔNG DOANH THU',
              timeRange: isAllTimeIntent ? 'ALL_TIME' : isMonthlyIntent ? 'THIS_MONTH' : undefined,
              allTimeRevenueVnd: allTime,
              allTimePaidRevenueVnd: allTimePaid,
              monthlyRevenueVnd: rev,
              unpaidRevenueVnd: unpaid,
              availableBalanceVnd: availableBalance,
              ...(previousMonthRevenueVnd !== undefined ? { previousMonthRevenueVnd } : {}),
              ...(monthlyDeltaAmountVnd !== undefined ? { monthlyDeltaAmountVnd } : {}),
              ...(monthlyDeltaPercent !== undefined ? { monthlyDeltaPercent } : {}),
              ...(trend6Months.length > 0 ? { trend6Months } : {}),
              collectionRatePercent,
              totalInvoicesCount: totalInvoices,
              paidInvoicesCount: paidInvoices,
              unpaidInvoicesCount: unpaidInvoices,
              targetRouteToken: routeToken,
              summary,
              guidance: {
                metricDefinitions: {
                  allTimeRevenueVnd:
                    'Tổng doanh thu lũy kế từ trước đến nay (từ đầu đến hiện tại) của doanh nghiệp.',
                  allTimePaidRevenueVnd:
                    'Tổng số tiền thực tế đã thu được từ trước đến nay (đã thanh toán thành công).',
                  monthlyRevenueVnd: 'Doanh thu phát sinh riêng trong tháng này.',
                  unpaidRevenueVnd: 'Tổng tiền các hóa đơn khách hàng còn nợ / chưa thanh toán.',
                },
                answeringRules: [
                  isAllTimeIntent
                    ? `Người dùng hỏi về TỔNG DOANH THU TỪ ĐẦU ĐẾN HIỆN TẠI của doanh nghiệp. BẮT BUỘC dùng con số allTimeRevenueVnd (${allTime.toLocaleString('vi-VN')} đ) làm câu trả lời chính. BẮT BUỘC mở đầu bằng: "Tổng doanh thu từ đầu đến hiện tại của doanh nghiệp bạn là ${allTime.toLocaleString('vi-VN')} đ...". TUYỆT ĐỐI KHÔNG mở đầu bằng "Doanh thu hàng tháng của bạn hiện tại là..." vì sai lệch hoàn toàn câu hỏi.`
                    : isMonthlyIntent
                      ? `Người dùng hỏi về doanh thu tháng này. BẮT BUỘC trả lời con số monthlyRevenueVnd (${rev.toLocaleString('vi-VN')} đ).`
                      : 'Khi người dùng hỏi "Tổng doanh thu từ đầu đến hiện tại", "từ trước đến nay", "lũy kế", "tổng thu nhập của doanh nghiệp": BẮT BUỘC dùng allTimeRevenueVnd (và allTimePaidRevenueVnd) để trả lời. TUYỆT ĐỐI không dùng monthlyRevenueVnd để trả lời cho câu hỏi tổng doanh thu từ trước đến nay.',
                  'Chỉ dùng monthlyRevenueVnd khi người dùng hỏi cụ thể về "doanh thu tháng này" hoặc "doanh thu hàng tháng".',
                ],
              },
            };
          }

          default:
            return { error: `Phân hệ dữ liệu ${domain} không hợp lệ.` };
        }
      }

      return { error: `Công cụ ${functionName} không được hỗ trợ` };
    } catch (err: any) {
      this.logger.warn(`Execute tool ${functionName} failed: ${err.message}`);
      return { error: 'Lỗi thực thi công cụ tra cứu' };
    }
  }

  /**
   * Reversible Pseudonymization Hydration:
   * Replaces token placeholders ([[TENANT_X]], [[ROUTE_CTR_X]]) with real names and direct deep links
   */
  private deTokenizeResponse(
    aiResult: AiSummaryResult,
    vault?: EntityVault,
  ): AiSummaryResult {
    if (!vault) return aiResult;

    let hydratedAnswer = aiResult.answer;
    // 1. Hydrate customer names & all PII tokens in answer (sorted length descending)
    const sortedTokens = Array.from(vault.tokenToName.entries()).sort(
      (a, b) => b[0].length - a[0].length,
    );
    for (const [token, realValue] of sortedTokens) {
      hydratedAnswer = hydratedAnswer.split(token).join(realValue);
    }

    // Anti-hallucination verifier: Strip parenthesized fabricated names (e.g. "Khách Võ Thị Bích Thảo (Đỗ Thanh Hằng)" -> "Khách Võ Thị Bích Thảo")
    hydratedAnswer = hydratedAnswer.replace(
      /([A-ZÀ-Ỵ][a-zà-ỹ]+(?:\s+[A-ZÀ-Ỵ][a-zà-ỹ]+)+)\s*\(([A-ZÀ-Ỵ][a-zà-ỹ]+(?:\s+[A-ZÀ-Ỵ][a-zà-ỹ]+)+)\)/gu,
      (match, p1, p2) => p1,
    );

    let hydratedRoute = aiResult.actionIntent?.targetRoute || '/provider/dashboard';
    let hydratedTitle = aiResult.actionIntent?.title || 'Xem chi tiết';

    // 2. Hydrate tokenized route if targetRoute is a vault token
    if (vault.tokenToRoute.has(hydratedRoute)) {
      const routeInfo = vault.tokenToRoute.get(hydratedRoute)!;
      hydratedRoute = routeInfo.route;
      if (routeInfo.title && (!hydratedTitle || hydratedTitle === 'Xem chi tiết')) {
        hydratedTitle = routeInfo.title;
      }
    }

    // 3. Hydrate any names or tokens appearing inside title or answer
    for (const [token, realName] of sortedTokens) {
      hydratedTitle = hydratedTitle.split(token).join(realName);
    }
    const sortedRoutes = Array.from(vault.tokenToRoute.entries()).sort(
      (a, b) => b[0].length - a[0].length,
    );
    for (const [token, routeInfo] of sortedRoutes) {
      hydratedAnswer = hydratedAnswer.split(token).join(routeInfo.route);
    }

    return {
      ...aiResult,
      answer: hydratedAnswer,
      actionIntent: {
        title: hydratedTitle,
        targetRoute: hydratedRoute,
      },
    };
  }

  private emitAiAudit(
    providerId: string,
    status: string,
    latencyMs: number,
    cacheHit: boolean,
    model?: string,
  ): void {
    this.auditEmitter?.emit({
      serviceName: 'api-gateway',
      action: 'OTHER',
      entityType: 'PROVIDER_SEARCH',
      entityId: providerId,
      newData: {
        event: 'PROVIDER_UNIVERSAL_SEARCH_AI',
        status,
        latencyMs,
        cacheHit,
        agentVersion: SEARCH_AGENT_VERSION,
        ...(model ? { model } : {}),
      },
    });
  }

  private filterQuickActions(
    query: string,
    providerType?: ProviderWorkspaceType,
  ): QuickActionItem[] {
    const scopedActions = ALL_QUICK_ACTIONS.filter(
      (a) => !a.scopes || !providerType || a.scopes.includes(providerType),
    );

    if (!query) {
      return scopedActions.slice(0, 6).map(({ id, title, route }) => ({ id, title, route }));
    }
    const normalizedQuery = normalizeVietnamese(query);
    const matched = scopedActions.filter((action) => {
      if (normalizeVietnamese(action.title).includes(normalizedQuery)) return true;
      return (action.keywords || []).some((kw) => kw.includes(normalizedQuery));
    });
    const list = matched.length > 0 ? matched : scopedActions.slice(0, 3);
    return list.map(({ id, title, route }) => ({ id, title, route }));
  }

  private sweepExpiredRateLimits(now: number, windowMs: number): void {
    for (const [key, timestamps] of this.inMemoryRateLimits.entries()) {
      const valid = timestamps.filter((t) => t > now - windowMs);
      if (valid.length === 0) {
        this.inMemoryRateLimits.delete(key);
      }
    }
  }

  private async getFromCache(key: string): Promise<AiSummaryResult | null> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        const val = await this.redisClient.get(key);
        if (val) return JSON.parse(val);
      } catch (err: any) {
        this.logger.warn(`Redis get cache failed: ${err.message}`);
      }
    }
    const item = this.inMemoryCache.get(key);
    if (item) {
      if (item.expiresAt > Date.now()) {
        return item.data;
      }
      this.inMemoryCache.delete(key);
    }
    return null;
  }

  private async setCache(
    key: string,
    data: AiSummaryResult,
    ttlSeconds: number,
  ): Promise<void> {
    if (this.redisClient && this.redisClient.status === 'ready') {
      try {
        await this.redisClient.set(key, JSON.stringify(data), 'EX', ttlSeconds);
        return;
      } catch (err: any) {
        this.logger.warn(`Redis set cache failed: ${err.message}`);
      }
    }
    const now = Date.now();
    for (const [k, entry] of this.inMemoryCache.entries()) {
      if (entry.expiresAt <= now) {
        this.inMemoryCache.delete(k);
      }
    }
    if (!this.inMemoryCache.has(key) && this.inMemoryCache.size >= this.maxInMemoryEntries) {
      const oldestKey = this.inMemoryCache.keys().next().value;
      if (oldestKey) this.inMemoryCache.delete(oldestKey);
    }
    this.inMemoryCache.set(key, {
      data,
      expiresAt: now + ttlSeconds * 1000,
    });
  }
}
