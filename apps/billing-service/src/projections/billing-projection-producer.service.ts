import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  BillingSyncEventPatterns,
  hasActiveProjectionRoute,
  OutboxService,
} from '@app/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class BillingProjectionProducerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
  ) {}

  runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === 'function'
      ? (this.prisma as any).$transaction(fn)
      : fn(this.prisma);
  }

  async enqueueInvoiceSummarySynced(
    tx: any,
    invoice: {
      id: string;
      contractId?: string | null;
      providerId: string;
      customerId?: string | null;
      purpose?: string | null;
      status: string;
      total: any;
      paidAmount?: any;
      availableRefundAmount?: any;
      dueAt?: Date | string | null;
      paidAt?: Date | string | null;
      revision?: number;
      isDeleted?: boolean;
    },
  ): Promise<void> {
    if (
      !this.outboxService ||
      !tx?.outboxMessage ||
      !hasActiveProjectionRoute(BillingSyncEventPatterns.INVOICE_SUMMARY_SYNCED)
    ) {
      return;
    }

    const totalNum = Number(invoice.total ?? 0);
    const paidAmountNum =
      invoice.paidAmount !== undefined && invoice.paidAmount !== null
        ? Number(invoice.paidAmount)
        : invoice.status === 'PAID'
          ? totalNum
          : 0;
    const rev = invoice.revision ?? 1;

    await this.outboxService.enqueueEvent(tx, {
      eventType: BillingSyncEventPatterns.INVOICE_SUMMARY_SYNCED,
      aggregateType: 'Invoice',
      aggregateId: invoice.id,
      aggregateRevision: rev,
      correlationId: randomUUID(),
      providerId: invoice.providerId,
      payload: {
        invoiceId: invoice.id,
        id: invoice.id,
        contractId: invoice.contractId ?? null,
        providerId: invoice.providerId,
        customerId: invoice.customerId ?? null,
        purpose: invoice.purpose || 'SERVICE',
        status: invoice.status,
        total: totalNum,
        paidAmount: paidAmountNum,
        availableRefundAmount: Number(invoice.availableRefundAmount ?? 0),
        dueAt: invoice.dueAt ? new Date(invoice.dueAt).toISOString() : null,
        paidAt: invoice.paidAt ? new Date(invoice.paidAt).toISOString() : null,
        revision: rev,
        isDeleted: Boolean(invoice.isDeleted),
      },
    });
  }
}
