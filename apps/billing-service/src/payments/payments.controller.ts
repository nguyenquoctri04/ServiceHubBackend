import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { BillingEventPatterns } from '@app/common';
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
    return this.payoutsService.handleViolationRefundApproved(envelope.payload);
  }
}
