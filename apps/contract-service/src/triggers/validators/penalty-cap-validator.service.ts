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
}

