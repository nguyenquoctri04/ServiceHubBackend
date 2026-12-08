import { ClauseTier } from '@prisma/client-contract';
import { PenaltyCapValidatorService } from './penalty-cap-validator.service';

describe('PenaltyCapValidatorService', () => {
  let validator: PenaltyCapValidatorService;

  beforeEach(() => {
    validator = new PenaltyCapValidatorService();
  });

  describe('B2B Commercial Penalty Cap (Article 301 Commercial Law 2005)', () => {
    it('should approve B2B penalty rate <= 8%', () => {
      const result = validator.validateClauseParameters({
        tier: ClauseTier.TIER_1,
        category: 'BILLING',
        parameters: { penaltyRate: 8 },
        isB2B: true,
      });

      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should reject B2B penalty rate > 8% with legal citation', () => {
      const result = validator.validateClauseParameters({
        tier: ClauseTier.TIER_1,
        category: 'BILLING',
        parameters: { penaltyRate: 15 },
        isB2B: true,
      });

      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain('vượt quá trần tối đa 8% theo Điều 301 Luật Thương mại 2005');
    });
  });

  describe('B2C Consumer Protection (Article 25 Consumer Rights Law 2023)', () => {
    it('should reject automatic fine / fund deduction for consumer contracts', () => {
      const result = validator.validateClauseParameters({
        tier: ClauseTier.TIER_1,
        category: 'BILLING',
        parameters: { autoDeductionEnabled: true },
        isB2B: false,
      });

      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain('Điều 25 Luật Bảo vệ quyền lợi người tiêu dùng 2023');
    });

    it('should approve consumer clause requiring human dispute resolution', () => {
      const result = validator.validateClauseParameters({
        tier: ClauseTier.TIER_1,
        category: 'BILLING',
        parameters: { autoDeductionEnabled: false, penaltyRate: 5 },
        isB2B: false,
      });

      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('Accommodation Deposit Rules', () => {
    it('should approve tenancy deposit of 1 to 3 months', () => {
      const result = validator.validateClauseParameters({
        tier: ClauseTier.TIER_1,
        category: 'HOUSING',
        parameters: { depositMonths: 2 },
        isB2B: false,
      });

      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should reject excessive tenancy deposit > 3 months', () => {
      const result = validator.validateClauseParameters({
        tier: ClauseTier.TIER_1,
        category: 'HOUSING',
        parameters: { depositMonths: 6 },
        isB2B: false,
      });

      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain('vượt quá ngưỡng cho phép tối đa 3 tháng');
    });
  });

  describe('evaluateDisputeCaps (Dispute Pre-Adjudication)', () => {
    it('enforces 8% B2B penalty cap separate from maxRefundCap and flags claimedAmount exceeding cap', () => {
      const res = validator.evaluateDisputeCaps({
        isB2B: true,
        contractMonthlyValue: 10_000_000,
        depositAmount: 20_000_000,
        claimedAmount: 2_000_000,
      });

      expect(res.contractType).toBe('B2B');
      expect(res.maxPenaltyCap).toBe(800_000);
      expect(res.maxRefundCap).toBe(20_000_000);
      expect(res.isPenaltyWithinCap).toBe(false);
      expect(res.capValidationSource).toBe(
        'PenaltyCapValidatorService:rule-vn-commercial-law-8-percent',
      );
    });

    it('approves B2B claimedAmount <= 8% cap', () => {
      const res = validator.evaluateDisputeCaps({
        isB2B: true,
        contractMonthlyValue: 10_000_000,
        claimedAmount: 500_000,
      });

      expect(res.maxPenaltyCap).toBe(800_000);
      expect(res.isPenaltyWithinCap).toBe(true);
    });

    it('evaluates B2C consumer protection thresholds separately from B2B', () => {
      const res = validator.evaluateDisputeCaps({
        isB2B: false,
        contractMonthlyValue: 5_000_000,
        depositAmount: 5_000_000,
        claimedAmount: 1_500_000,
      });

      expect(res.contractType).toBe('B2C');
      expect(res.maxPenaltyCap).toBe(1_000_000);
      expect(res.maxRefundCap).toBe(5_000_000);
      expect(res.isPenaltyWithinCap).toBe(false);
      expect(res.capValidationSource).toBe(
        'PenaltyCapValidatorService:rule-vn-consumer-law-2023',
      );
    });

    it('returns maxPenaltyCap: null when contractMonthlyValue is missing (never divides/multiplies by 0)', () => {
      const res = validator.evaluateDisputeCaps({
        isB2B: true,
        contractMonthlyValue: null,
        depositAmount: null,
        claimedAmount: 500_000,
      });

      expect(res.maxPenaltyCap).toBeNull();
      expect(res.maxRefundCap).toBeNull();
      expect(res.isPenaltyWithinCap).toBe(true);
      expect(res.validationNote).toContain('không thể tính trần phạt vi phạm tự động');
    });

    it('clamps statutory cap by contractual contractPenaltyPercentCap when lower', () => {
      const res = validator.evaluateDisputeCaps({
        isB2B: true,
        contractMonthlyValue: 10_000_000,
        depositAmount: 20_000_000,
        claimedAmount: 600_000,
        contractPenaltyPercentCap: 5,
      });

      expect(res.maxPenaltyCap).toBe(500_000);
      expect(res.isPenaltyWithinCap).toBe(false);
      expect(res.validationNote).toContain('5%');
    });
  });
});

