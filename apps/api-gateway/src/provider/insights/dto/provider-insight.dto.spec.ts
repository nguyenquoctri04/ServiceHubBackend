import {
  validateRouteAllowlist,
  RevenueDriverSchema,
  ActionIntentSchema,
  ProviderInsightSchema,
} from './provider-insight.dto';

describe('ProviderInsight DTO & Validation', () => {
  describe('validateRouteAllowlist', () => {
    it('should accept valid provider routes', () => {
      expect(validateRouteAllowlist('/provider/contracts')).toBe('/provider/contracts');
      expect(validateRouteAllowlist('/provider/contracts/d5b4a9a0-1234')).toBe(
        '/provider/contracts/d5b4a9a0-1234',
      );
      expect(validateRouteAllowlist('/provider/billing')).toBe('/provider/billing');
      expect(validateRouteAllowlist('/provider/billing?status=OVERDUE')).toBe(
        '/provider/billing?status=OVERDUE',
      );
      expect(validateRouteAllowlist('/provider/violations')).toBe('/provider/violations');
      expect(validateRouteAllowlist('/provider/violations?status=REPORTED')).toBe(
        '/provider/violations?status=REPORTED',
      );
      expect(validateRouteAllowlist('/provider/violations/')).toBe('/provider/violations');
      expect(validateRouteAllowlist('/provider/catalog')).toBe('/provider/catalog');
      expect(validateRouteAllowlist('/provider/meter-reading')).toBe('/provider/meter-reading');
      expect(validateRouteAllowlist('/provider/dashboard')).toBe('/provider/dashboard');
      expect(validateRouteAllowlist('/provider/revenue')).toBe('/provider/revenue');
      expect(validateRouteAllowlist('/provider/settings')).toBe('/provider/settings');
      expect(validateRouteAllowlist('/provider/customers/cust-101')).toBe(
        '/provider/customers/cust-101',
      );
      expect(validateRouteAllowlist('/provider/properties/prop-888')).toBe(
        '/provider/properties/prop-888',
      );
      // Normalized trailing slashes
      expect(validateRouteAllowlist('/provider/contracts/')).toBe('/provider/contracts');
      expect(validateRouteAllowlist('/provider/billing///')).toBe('/provider/billing');
    });

    it('should reject external URLs, javascript:, and invalid domains', () => {
      expect(validateRouteAllowlist('javascript:alert(1)')).toBeNull();
      expect(validateRouteAllowlist('https://phishing.com/steal')).toBeNull();
      expect(validateRouteAllowlist('//evil.com/test')).toBeNull();
      expect(validateRouteAllowlist('/admin/users')).toBeNull();
      expect(validateRouteAllowlist('/provider/contracts/<script>alert(1)</script>')).toBeNull();
      expect(validateRouteAllowlist('')).toBeNull();
      expect(validateRouteAllowlist(null as any)).toBeNull();
      expect(validateRouteAllowlist(undefined as any)).toBeNull();
    });
  });

  describe('RevenueDriverSchema', () => {
    it('should parse valid revenue driver', () => {
      const valid = {
        claim: 'Doanh thu dịch vụ tăng do thêm 3 hợp đồng giặt là',
        impactAmount: 4500000,
        direction: 'POSITIVE',
        sourceRef: 'billing:invoices:2026-11',
        confidence: 0.95,
      };
      const result = RevenueDriverSchema.safeParse(valid);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.claim).toBe(valid.claim);
        expect(result.data.direction).toBe('POSITIVE');
      }
    });

    it('should normalize string impactAmount, lowercase direction, and percentage confidence', () => {
      const flexible = {
        claim: 'Doanh thu giảm',
        impactAmount: '-12,500,000 đ',
        direction: 'negative',
        sourceRef: 'billing:invoices',
        confidence: 95, // percentage 95% -> 0.95
      };
      const result = RevenueDriverSchema.safeParse(flexible);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.impactAmount).toBe(-12500000);
        expect(result.data.direction).toBe('NEGATIVE');
        expect(result.data.confidence).toBe(0.95);
      }
    });

    it('should default invalid direction to NEUTRAL instead of failing', () => {
      const invalidDir = {
        claim: 'Doanh thu biến động',
        impactAmount: 1000,
        direction: 'UNKNOWN_DIRECTION',
        sourceRef: 'billing:invoices',
      };
      const result = RevenueDriverSchema.safeParse(invalidDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.direction).toBe('NEUTRAL');
      }
    });

    it('should force impactAmount to be negative when direction is NEGATIVE even if model passed positive number', () => {
      const positiveInputWithNegativeDir = {
        claim: 'Doanh thu sụt giảm do phòng trống',
        impactAmount: 95000000, // model passed positive number
        direction: 'NEGATIVE',
        sourceRef: 'billing:invoices',
      };
      const result = RevenueDriverSchema.safeParse(positiveInputWithNegativeDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.impactAmount).toBe(-95000000);
      }
    });
  });

  describe('ActionIntentSchema', () => {
    it('should sanitize targetRoute to null if route is outside allowlist', () => {
      const intentWithEvilRoute = {
        id: 'intent-1',
        priority: 'HIGH',
        title: 'Thanh toán tiền phòng',
        description: 'Nhắc khách thuê thanh toán',
        intentType: 'PREFILL_PAYMENT_REMINDER',
        targetRoute: 'javascript:alert(document.cookie)',
        prefilledPayload: { amount: 5000000 },
        requiresConfirmation: true,
      };

      const result = ActionIntentSchema.safeParse(intentWithEvilRoute);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.targetRoute).toBeNull();
      }
    });

    it('should keep valid targetRoute intact', () => {
      const intent = {
        id: 'intent-2',
        priority: 'MEDIUM',
        title: 'Gia hạn hợp đồng Căn hộ A101',
        description: 'Hợp đồng sắp hết hạn',
        intentType: 'PREFILL_CONTRACT_AMENDMENT',
        targetRoute: '/provider/contracts/contract-123',
        prefilledPayload: { extensionMonths: 12 },
        requiresConfirmation: true,
      };

      const result = ActionIntentSchema.safeParse(intent);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.targetRoute).toBe('/provider/contracts/contract-123');
      }
    });

    it('should handle null targetRoute and normalize lowercase priority', () => {
      const intentWithNullRoute = {
        id: 'intent-3',
        priority: 'high',
        title: 'Xem hóa đơn',
        description: 'Hóa đơn tháng này',
        intentType: 'VIEW_INVOICE_DETAIL',
        targetRoute: null,
      };

      const result = ActionIntentSchema.safeParse(intentWithNullRoute);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.targetRoute).toBeNull();
        expect(result.data.priority).toBe('HIGH');
        expect(result.data.prefilledPayload).toEqual({});
      }
    });
  });

  describe('ProviderInsightSchema', () => {
    it('should parse complete insight payload with defaults', () => {
      const payload = {
        summary: 'Doanh thu tháng 11 đạt 185.000.000 VNĐ, tăng 5.2% so với tháng trước.',
        revenueDrivers: [
          {
            claim: 'Tăng thu phòng trọ',
            impactAmount: 10000000,
            direction: 'POSITIVE',
            sourceRef: 'billing:invoices:2026-11',
          },
        ],
        actionIntents: [
          {
            id: 'intent-1',
            title: 'Xem hóa đơn',
            description: 'Kiểm tra các hóa đơn quá hạn',
            intentType: 'VIEW_INVOICE_DETAIL',
            targetRoute: '/provider/billing',
          },
        ],
        dataStatus: 'COMPLETE',
      };

      const result = ProviderInsightSchema.safeParse(payload);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.summary).toContain('185.000.000 VNĐ');
        expect(result.data.revenueDrivers.length).toBe(1);
        expect(result.data.actionIntents[0].targetRoute).toBe('/provider/billing');
        expect(result.data.asOf).toBeDefined();
      }
    });
  });
});
