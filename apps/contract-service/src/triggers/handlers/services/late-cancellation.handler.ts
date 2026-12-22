import { Injectable } from '@nestjs/common';
import { BillingEventPatterns, EventAggregateTypes } from '@app/common';
import { ITriggerHandler, TriggerHandlerContext, TriggerHandlerResult } from '../trigger-handler.interface';

@Injectable()
export class LateCancellationHandler implements ITriggerHandler {
  readonly triggerCode = 'TRIG_LATE_CANCELLATION';

  canHandle(triggerCode: string): boolean {
    return triggerCode === this.triggerCode;
  }

  async execute(ctx: TriggerHandlerContext): Promise<TriggerHandlerResult> {
    const { contract, tx, now, outboxService, executionId, inputSnapshot } = ctx;

    const cancelledAt = inputSnapshot?.cancelledAt ? new Date(inputSnapshot.cancelledAt) : now;
    const appointmentTime = inputSnapshot?.appointmentTime ? new Date(inputSnapshot.appointmentTime) : now;
    const serviceValue = Number(inputSnapshot?.serviceValue || 0);
    const isB2B = Boolean(inputSnapshot?.isB2B);

    // Tính thời gian hủy trước giờ hẹn (tính bằng giờ)
    const hoursBeforeAppointment = (appointmentTime.getTime() - cancelledAt.getTime()) / (1000 * 60 * 60);

    const customFreeHours = (contract as any)?.termsParameters?.cancellationFreeHours;
    const minFreeHours = Number(customFreeHours || 2);

    // Nếu hủy trước minFreeHours trở lên -> Hủy hợp lệ, không phạt sát giờ
    if (hoursBeforeAppointment >= minFreeHours) {
      return {
        success: true,
        actionTaken: 'NOOP_CANCELLATION_ON_TIME',
        resultPayload: { lateCancellation: false, hoursBeforeAppointment, minFreeHours },
      };
    }

    // Hủy sát giờ (< 2 giờ): Xử lý chế tài tuân thủ pháp luật Việt Nam
    if (isB2B) {
      // 1. Khách hàng B2B (Doanh nghiệp/Thương nhân): Áp dụng trần phạt tối đa 8% theo Điều 301 Luật Thương mại 2005
      const requestedPenaltyRate = Number(inputSnapshot?.penaltyRate || 8);
      const effectivePenaltyRate = Math.min(requestedPenaltyRate, 8); // Không bao giờ vượt quá 8%
      const penaltyAmount = Math.round(serviceValue * (effectivePenaltyRate / 100));

      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: BillingEventPatterns.PENALTY_IMPOSED,
        payload: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          providerId: contract.providerId,
          customerId: contract.customerId,
          serviceValue,
          effectivePenaltyRate,
          penaltyAmount,
          legalBasis: 'Điều 301 Luật Thương mại 2005 (Trần phạt tối đa 8% nghĩa vụ vi phạm)',
          reason: `Phạt hủy lịch dịch vụ sát giờ (${hoursBeforeAppointment.toFixed(1)}h trước giờ hẹn).`,
          imposedAt: now.toISOString(),
          executionId,
        },
      });

      return {
        success: true,
        actionTaken: 'B2B_LATE_PENALTY_APPLIED',
        resultPayload: {
          isB2B: true,
          lateCancellation: true,
          effectivePenaltyRate,
          penaltyAmount,
        },
      };
    } else {
      // 2. Khách hàng B2C (Người tiêu dùng cá nhân): Tuân thủ Điều 25 Luật BVQLNTD 2023
      // Tuyệt đối không tự động trừ tiền trong ví/thẻ của khách.
      // Phát hành hóa đơn đề xuất bồi thường chi phí chuẩn bị của thợ để hai bên đối soát.
      const customB2CFee = (contract as any)?.termsParameters?.lateCancellationFee;
      const compensationAmount = Math.min(Number(inputSnapshot?.compensationAmount || customB2CFee || 50000), serviceValue * 0.1 || 100000);

      await outboxService.publishLocal(tx, {
        aggregateType: EventAggregateTypes.CONTRACT,
        aggregateId: contract.id,
        aggregateRevision: contract.revision,
        orderingKey: contract.id,
        eventType: BillingEventPatterns.B2C_COMPENSATION_PROPOSED,
        payload: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          providerId: contract.providerId,
          customerId: contract.customerId,
          compensationAmount,
          legalBasis: 'Điều 25 Luật Bảo vệ quyền lợi người tiêu dùng 2023 (Chặn tự ý trừ tiền tài khoản người tiêu dùng)',
          reason: `Đề xuất bồi thường chi phí đi lại của thợ do hủy lịch sát giờ (${hoursBeforeAppointment.toFixed(1)}h).`,
          proposedAt: now.toISOString(),
          executionId,
        },
      });

      return {
        success: true,
        actionTaken: 'B2C_COMPENSATION_PROPOSED',
        resultPayload: {
          isB2B: false,
          lateCancellation: true,
          compensationAmount,
          autoDeducted: false,
        },
      };
    }
  }
}

