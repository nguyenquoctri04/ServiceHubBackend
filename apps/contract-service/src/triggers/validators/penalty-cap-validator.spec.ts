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
});

