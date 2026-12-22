import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { MessagePattern } from '@nestjs/microservices';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { BillingEventPatterns, normalizeEventEnvelope } from '@app/common';
import { PaymentsService } from './payments.service';
import { PayoutsService } from '../payouts/payouts.service';

@Controller()
export class PaymentsController {
  constructor(
    private readonly service: PaymentsService,
    private readonly payoutsService: PayoutsService,
  ) {}

  @EventPattern(BillingEventPatterns.VIOLATION_REFUND_APPROVED)
  handleViolationRefundApproved(@Payload() envelope: {
    id: string;
    payload: {
      violationCaseId: string;
      invoiceId: string;
      contractId: string;
      customerId: string;
      providerId: string;
      adminId: string;
      ratePercent?: number;
      refundAmount: number;
      refundMode: "PERCENTAGE" | "AMOUNT";
      reason: string;
    };
  }) {
    const normalizedEnvelope = normalizeEventEnvelope(envelope as any);
    if (!normalizedEnvelope.payload) {
      throw new Error('Invalid violation refund approved envelope: missing payload/data.');
    }
    return this.payoutsService.handleViolationRefundApproved(
      normalizedEnvelope.payload,
    );
  }

  @MessagePattern({ cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL })
  finalizeContractRenewal(@Payload() payload: { renewalContractId: string; previousContractId: string }) {
    return this.payoutsService.finalizeContractRenewal(payload);
  }
}
