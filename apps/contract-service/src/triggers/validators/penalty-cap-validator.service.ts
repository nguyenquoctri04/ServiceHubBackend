import { Injectable, Logger } from '@nestjs/common';
import { ClauseTier } from '@prisma/client-contract';

export interface ClauseValidationContext {
  tier?: ClauseTier;
  category?: string;
  parameters: Record<string, any>;
  isB2B?: boolean;
  requiresSignature?: boolean;
  monthlyPrice?: number;
}

export interface ValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
}

export interface DisputeCapContext {
  isB2B?: boolean;
  contractMonthlyValue?: number | null;
  depositAmount?: number | null;
  claimedAmount?: number | null;
  documentedDamageAmount?: number | null;
  contractPenaltyPercentCap?: number | null;
  violationType?: string;
}

export interface DisputeCapResult {
  contractType: 'B2B' | 'B2C';
  claimedAmount: number | null;
  maxPenaltyCap: number | null;
  maxRefundCap: number | null;
  capValidationSource: string;
  isPenaltyWithinCap: boolean;
  validationNote: string;
}

@Injectable()
export class PenaltyCapValidatorService {
  private readonly logger = new Logger(PenaltyCapValidatorService.name);

  public static readonly MAX_B2B_PENALTY_PERCENT = 8;
  public static readonly MAX_HOUSING_DEPOSIT_MONTHS = 3;

  /**
   * Thẩm định tham số điều khoản và chính sách phạt theo luật định Việt Nam
   */
  public validateClauseParameters(ctx: ClauseValidationContext): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const { parameters, isB2B } = ctx;

    if (!parameters || typeof parameters !== 'object') {
      return { isValid: true, errors: [], warnings: [] };
    }

    // 1. Kiểm tra trần phạt vi phạm thương mại (Điều 301 Luật Thương mại 2005)
    if (isB2B) {
      const penaltyRate = parameters.penaltyRate ?? parameters.penaltyPercentage ?? parameters.latePenaltyRate;
      if (typeof penaltyRate === 'number' && penaltyRate > PenaltyCapValidatorService.MAX_B2B_PENALTY_PERCENT) {
        errors.push(
          `Mức phạt vi phạm ${penaltyRate}% vượt quá trần tối đa ${PenaltyCapValidatorService.MAX_B2B_PENALTY_PERCENT}% theo Điều 301 Luật Thương mại 2005.`,
        );
      }
    }

    // 2. Kiểm tra điều khoản bảo vệ người tiêu dùng (Điều 25 Luật Bảo vệ quyền lợi NTD 2023)
    if (!isB2B) {
      if (parameters.autoDeductionEnabled === true || parameters.allowAutoFine === true) {
        errors.push(
          'Điều khoản tự ý trừ tiền hoặc đơn phương phạt người tiêu dùng vi phạm Điều 25 Luật Bảo vệ quyền lợi người tiêu dùng 2023. Bắt buộc phải qua bước hòa giải hoặc phê duyệt của con người.',
        );
      }

      if (parameters.penaltyRate && typeof parameters.penaltyRate === 'number' && parameters.penaltyRate > 20) {
        warnings.push(
          `Mức phạt ${parameters.penaltyRate}% có thể bị coi là điều khoản bất công đối với người tiêu dùng theo Luật Bảo vệ quyền lợi NTD 2023.`,
        );
      }
    }

    // 3. Kiểm tra tiền đặt cọc nhà ở (chuẩn Luật Nhà ở & Thực tiễn BĐS)
    if (ctx.category === 'LIFECYCLE' || ctx.category === 'HOUSING' || ctx.monthlyPrice !== undefined) {
      const depositMonths = parameters.depositMonths;
      if (typeof depositMonths === 'number' && depositMonths > PenaltyCapValidatorService.MAX_HOUSING_DEPOSIT_MONTHS) {
        errors.push(
          `Tiền đặt cọc nhà ở (${depositMonths} tháng) vượt quá ngưỡng cho phép tối đa ${PenaltyCapValidatorService.MAX_HOUSING_DEPOSIT_MONTHS} tháng.`,
        );
      }
      if (ctx.monthlyPrice && ctx.monthlyPrice > 0 && typeof parameters.depositAmount === 'number') {
        const maxDepositAllowed = ctx.monthlyPrice * PenaltyCapValidatorService.MAX_HOUSING_DEPOSIT_MONTHS;
        if (parameters.depositAmount > maxDepositAllowed) {
          errors.push(
            `Tiền đặt cọc (${parameters.depositAmount.toLocaleString('vi-VN')} đ) vượt quá trần tối đa 3 tháng tiền thuê (${maxDepositAllowed.toLocaleString('vi-VN')} đ) theo quy định Luật Nhà ở.`,
          );
        }
      }
    }

    // 4. Kiểm tra thời hạn khắc phục vi phạm (Cure Period)
    if (parameters.requiresImmediateTermination === true && !parameters.curePeriodDays) {
      warnings.push(
        'Điều khoản chấm dứt hợp đồng ngay không có thời hạn khắc phục (Cure Period) tiềm ẩn rủi ro tranh chấp pháp lý theo Điều 428 Bộ luật Dân sự 2015.',
      );
    }
    if (parameters.curePeriodDays !== undefined) {
      const days = Number(parameters.curePeriodDays);
      if (days < 5 || days > 30) {
        errors.push('Thời gian gia hạn nợ trước khi xử phạt phải từ 5 đến 30 ngày theo Điều 428 BLDS 2015.');
      }
    }

    // 5. Kiểm tra thời hạn hoàn cọc (depositRefundDays)
    if (parameters.depositRefundDays !== undefined) {
      const refundDays = Number(parameters.depositRefundDays);
      if (refundDays < 3 || refundDays > 30) {
        errors.push('Thời hạn hoàn trả tiền đặt cọc phải từ 3 đến 30 ngày sau khi thanh lý hợp đồng.');
      }
    }

    // 6. Kiểm tra thời gian chờ nghiệm thu (silentAcceptanceHours)
    if (parameters.silentAcceptanceHours !== undefined) {
      const hours = Number(parameters.silentAcceptanceHours);
      if (hours < 12 || hours > 336) {
        errors.push('Thời gian chờ nghiệm thu dịch vụ phải từ 12 giờ đến 14 ngày.');
      }
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Đánh giá tất định trần phạt vi phạm (maxPenaltyCap) và trần hoàn trả/bồi thường (maxRefundCap)
   * cho một hồ sơ tranh chấp (Dispute Pre-Adjudication).
   * Tuyệt đối tách biệt 2 ngưỡng và trả về null khi thiếu giá trị hợp đồng (không chia/nhân với 0).
   */
  public evaluateDisputeCaps(ctx: DisputeCapContext): DisputeCapResult {
    const isB2B = Boolean(ctx.isB2B);
    const contractType: 'B2B' | 'B2C' = isB2B ? 'B2B' : 'B2C';

    const contractValue =
      typeof ctx.contractMonthlyValue === 'number' &&
        Number.isFinite(ctx.contractMonthlyValue) &&
        ctx.contractMonthlyValue > 0
        ? ctx.contractMonthlyValue
        : null;

    const depositAmount =
      typeof ctx.depositAmount === 'number' &&
        Number.isFinite(ctx.depositAmount) &&
        ctx.depositAmount > 0
        ? ctx.depositAmount
        : null;

    const documentedDamage =
      typeof ctx.documentedDamageAmount === 'number' &&
        Number.isFinite(ctx.documentedDamageAmount) &&
        ctx.documentedDamageAmount > 0
        ? ctx.documentedDamageAmount
        : null;

    const claimedAmount =
      typeof ctx.claimedAmount === 'number' &&
        Number.isFinite(ctx.claimedAmount) &&
        ctx.claimedAmount > 0
        ? Math.round(ctx.claimedAmount)
        : null;

    const statutoryPercent = isB2B
      ? PenaltyCapValidatorService.MAX_B2B_PENALTY_PERCENT
      : 20;
    const agreedPercent =
      typeof ctx.contractPenaltyPercentCap === 'number' &&
        Number.isFinite(ctx.contractPenaltyPercentCap) &&
        ctx.contractPenaltyPercentCap > 0
        ? Math.min(statutoryPercent, ctx.contractPenaltyPercentCap)
        : statutoryPercent;
    const clampedByContract = agreedPercent < statutoryPercent;

    let maxPenaltyCap: number | null = null;
    if (contractValue !== null) {
      maxPenaltyCap = Math.round((contractValue * agreedPercent) / 100);
    }

    const refundCandidates = [depositAmount, documentedDamage, contractValue].filter(
      (v): v is number => v !== null && v > 0,
    );
    const maxRefundCap =
      refundCandidates.length > 0 ? Math.round(Math.max(...refundCandidates)) : null;

    const capValidationSource = isB2B
      ? 'PenaltyCapValidatorService:rule-vn-commercial-law-8-percent'
      : 'PenaltyCapValidatorService:rule-vn-consumer-law-2023';

    let isPenaltyWithinCap = true;
    let validationNote = '';
    const capBasisLabel = clampedByContract
      ? `trần thỏa thuận hợp đồng ${agreedPercent}% (thấp hơn trần luật định ${statutoryPercent}%)`
      : isB2B
        ? 'trần phạt vi phạm 8% theo Điều 301 Luật Thương mại 2005'
        : 'ngưỡng bảo vệ người tiêu dùng theo Luật Bảo vệ quyền lợi NTD 2023';

    if (maxPenaltyCap === null) {
      validationNote =
        'Hợp đồng chưa có số liệu giá trị kỳ dịch vụ nên không thể tính trần phạt vi phạm tự động.';
    } else if (claimedAmount !== null) {
      if (claimedAmount > maxPenaltyCap) {
        isPenaltyWithinCap = false;
        validationNote = `Yêu cầu phạt ${claimedAmount.toLocaleString('vi-VN')} VNĐ vượt ${capBasisLabel} (${maxPenaltyCap.toLocaleString('vi-VN')} VNĐ).`;
      } else {
        validationNote = `Yêu cầu phạt ${claimedAmount.toLocaleString('vi-VN')} VNĐ nằm trong ${capBasisLabel} (${maxPenaltyCap.toLocaleString('vi-VN')} VNĐ).`;
      }
    } else {
      validationNote = `Trần phạt vi phạm tối đa theo ${capBasisLabel}: ${maxPenaltyCap.toLocaleString('vi-VN')} VNĐ.`;
    }

    return {
      contractType,
      claimedAmount,
      maxPenaltyCap,
      maxRefundCap,
      capValidationSource,
      isPenaltyWithinCap,
      validationNote,
    };
  }
}

