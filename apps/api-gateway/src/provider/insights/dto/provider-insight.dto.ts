import { z } from 'zod';

/**
 * Route Allowlist Regex: Chỉ cho phép các đường dẫn nội bộ hợp lệ cho Provider.
 * Hỗ trợ các route nghiệp vụ, sub-routes và query parameters an toàn.
 * Chặn đứng XSS, open-redirect, javascript: URI hoặc domain ngoài.
 */
export const ROUTE_ALLOWLIST_REGEX =
  /^\/provider\/(dashboard|revenue|settings|contracts|billing|customers|properties|violations|catalog|meter-reading)(\/[a-zA-Z0-9_-]+)*(\?[a-zA-Z0-9_=&.-]+)?$/;

/**
 * Hàm kiểm tra và khử nhiễm targetRoute
 */
export function validateRouteAllowlist(route: string | null | undefined): string | null {
  if (!route || typeof route !== 'string') {
    return null;
  }
  let trimmed = route.trim();
  if (
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('//') ||
    trimmed.includes('<') ||
    trimmed.includes('>')
  ) {
    return null;
  }
  // Loại bỏ trailing slash trước query param hoặc cuối chuỗi (ví dụ: '/provider/billing/?status=OVERDUE' -> '/provider/billing?status=OVERDUE')
  trimmed = trimmed.replace(/\/+(\?|$)/, '$1');

  return ROUTE_ALLOWLIST_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Zod Schema cho từng yếu tố biến động doanh thu (Revenue Driver)
 */
export const RevenueDriverSchema = z
  .object({
    claim: z.string().min(1),
    impactAmount: z.union([
      z.number(),
      z.string().transform((v) => {
        const clean = v.replace(/[^0-9.-]/g, '');
        return Number(clean) || 0;
      }),
    ]),
    direction: z
      .string()
      .optional()
      .transform((val) => {
        const u = (val || 'NEUTRAL').toUpperCase();
        return (['POSITIVE', 'NEGATIVE', 'NEUTRAL'].includes(u) ? u : 'NEUTRAL') as
          | 'POSITIVE'
          | 'NEGATIVE'
          | 'NEUTRAL';
      }),
    sourceRef: z.string().min(1),
    confidence: z
      .union([z.number(), z.string().transform((v) => Number(v))])
      .optional()
      .default(1.0)
      .transform((val) => {
        const num = Number(val);
        if (isNaN(num)) return 1.0;
        if (num > 1 && num <= 100) return Number((num / 100).toFixed(2));
        return Math.min(1, Math.max(0, num));
      }),
  })
  .transform((driver) => {
    let amount = driver.impactAmount;
    if (driver.direction === 'NEGATIVE' && amount > 0) {
      amount = -amount;
    } else if (driver.direction === 'POSITIVE' && amount < 0) {
      amount = Math.abs(amount);
    }
    return {
      ...driver,
      impactAmount: amount,
    };
  });

export type RevenueDriver = z.infer<typeof RevenueDriverSchema>;

/**
 * Zod Schema cho hành động 1-chạm (A2UI Action Intent)
 */
export const ActionIntentSchema = z.object({
  id: z.string().min(1),
  priority: z
    .string()
    .optional()
    .transform((val) => {
      const u = (val || 'MEDIUM').toUpperCase();
      return (['HIGH', 'MEDIUM', 'LOW'].includes(u) ? u : 'MEDIUM') as 'HIGH' | 'MEDIUM' | 'LOW';
    }),
  title: z.string().min(1),
  description: z.string().min(1),
  intentType: z.enum([
    'PREFILL_CONTRACT_AMENDMENT',
    'PREFILL_PAYMENT_REMINDER',
    'VIEW_CONTRACT_DETAIL',
    'VIEW_INVOICE_DETAIL',
  ]),
  targetRoute: z
    .string()
    .nullable()
    .optional()
    .transform((val) => validateRouteAllowlist(val)),
  prefilledPayload: z
    .record(z.string(), z.any())
    .nullable()
    .optional()
    .transform((v) => v || {}),
  requiresConfirmation: z.boolean().default(true),
});

export type ActionIntent = z.infer<typeof ActionIntentSchema>;

/**
 * Zod Schema cho toàn bộ phản hồi Provider Insight
 */
export const ProviderInsightSchema = z.object({
  summary: z.string().min(1),
  revenueDrivers: z.array(RevenueDriverSchema).default([]),
  actionIntents: z.array(ActionIntentSchema).default([]),
  dataStatus: z.enum(['COMPLETE', 'PARTIAL', 'DEGRADED', 'RULE_BASED']).default('COMPLETE'),
  asOf: z.string().default(() => new Date().toISOString()),
  modelMetadata: z
    .object({
      engine: z.string(),
      promptVersion: z.string(),
      generationTimeMs: z.number().optional(),
    })
    .optional(),
});

export type ProviderInsight = z.infer<typeof ProviderInsightSchema>;

/**
 * Snapshot cấu trúc số học xác thực thu thập từ Billing, Contract, Catalog
 */
export interface ProviderInsightSnapshot {
  providerId: string;
  providerType?: 'PROPERTY_MANAGER' | 'EXTERNAL_SERVICE';
  period: string; // e.g. "2026-11"
  propertyId?: string;
  serviceId?: string;
  generatedAt: string;
  revenue: {
    currentMonth: number;
    previousMonth: number;
    deltaAmount: number;
    deltaPercent: number;
    paidAmount: number;
    unpaidAmount: number;
    trend6Months?: Array<{ month: string; total: number }>;
    status: 'COMPLETE' | 'PARTIAL' | 'STALE';
  };
  contracts: {
    activeContracts: number;
    pendingRequests: number;
    expiringCount: number;
    churnPercent?: number;
    violationCount?: number;
    pendingViolationCount?: number;
    topExpiring: Array<{
      contractId: string;
      contractNumber?: string;
      roomName?: string;
      propertyName?: string;
      daysUntilExpiration: number;
      hasViolation?: boolean;
      violationType?: string;
      violationDescription?: string;
    }>;
  };
  occupancy: {
    totalRooms: number;
    occupiedRooms: number;
    reservedRooms?: number;
    vacantRooms?: number;
    unavailableRooms?: number;
    occupancyRate: number;
  };
  violations: {
    reportedCount: number;
    pendingCount?: number;
    customerViolationsCount?: number;
    providerComplaintsCount?: number;
    recentViolations?: Array<{
      id?: string;
      contractId?: string;
      contractNumber?: string;
      roomName?: string;
      violationType: string;
      description: string;
      canProcess: boolean;
      reportView?: string;
    }>;
  };
  meters: {
    totalMeters: number;
    recordedMeters: number;
  };
  snapshotHash: string;
}

/**
 * DTO nhận feedback từ Provider
 */
export class InsightFeedbackDto {
  insightRef: string;
  rating: 'USEFUL' | 'INACCURATE';
  reason?: string;
}
