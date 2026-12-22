import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { MessagePattern } from '@nestjs/microservices';
import { CustomerPatterns } from '@app/common/constants/customer.patterns';
import { BillingEventPatterns, EventEnvelope, InboxConsumerNames, InboxService, normalizeEventEnvelope, ServiceEventSources } from '@app/common';
import { PaymentsService } from './payments.service';
import { PayoutsService } from '../payouts/payouts.service';
import { PrismaService } from '../prisma/prisma.service';

@Controller()
export class PaymentsController {
  constructor(
    private readonly service: PaymentsService,
    private readonly payoutsService: PayoutsService,
    private readonly prisma: PrismaService,
    private readonly inboxService: InboxService,
  ) {}

  @EventPattern(BillingEventPatterns.VIOLATION_REFUND_APPROVED)
  async handleViolationRefundApproved(@Payload() rawEnvelope: EventEnvelope<{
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
    }>) {
    const envelope = normalizeEventEnvelope<{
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
    }>(rawEnvelope);
    const consumerName = InboxConsumerNames.BILLING_VIOLATION_REFUND_APPROVED;
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType || BillingEventPatterns.VIOLATION_REFUND_APPROVED,
      producer: envelope.source || ServiceEventSources.CONTRACT,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return { deduplicated: true };
    try {
      const result = await this.payoutsService.handleViolationRefundApproved(
        envelope.payload,
        (tx) => this.inboxService.markProcessed(tx, consumerName, envelope.id),
      );
      return result;
    } catch (error) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw error;
    }
  }

  @MessagePattern({ cmd: CustomerPatterns.FINALIZE_CONTRACT_RENEWAL })
  finalizeContractRenewal(@Payload() payload: { renewalContractId: string; previousContractId: string }) {
    return this.payoutsService.finalizeContractRenewal(payload);
  }
}
