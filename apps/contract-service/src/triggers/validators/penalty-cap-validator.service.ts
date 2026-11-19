import { Injectable, Logger } from '@nestjs/common';
import { ClauseTier } from '@prisma/client-contract';

export interface ClauseValidationContext {
  tier: ClauseTier;
  category: string;
  parameters: Record<string, any>;
  isB2B?: boolean;
  requiresSignature?: boolean;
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
    if (ctx.category === 'LIFECYCLE' || ctx.category === 'HOUSING') {
      const depositMonths = parameters.depositMonths;
      if (typeof depositMonths === 'number' && depositMonths > PenaltyCapValidatorService.MAX_HOUSING_DEPOSIT_MONTHS) {
        errors.push(
          `Tiền đặt cọc nhà ở (${depositMonths} tháng) vượt quá ngưỡng cho phép tối đa ${PenaltyCapValidatorService.MAX_HOUSING_DEPOSIT_MONTHS} tháng.`,
        );
      }
    }

    // 4. Kiểm tra thời hạn khắc phục vi phạm (Cure Period)
    if (parameters.requiresImmediateTermination === true && !parameters.curePeriodDays) {
      warnings.push(
        'Điều khoản chấm dứt hợp đồng ngay không có thời hạn khắc phục (Cure Period) tiềm ẩn rủi ro tranh chấp pháp lý theo Điều 428 Bộ luật Dân sự 2015.',
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }
}

