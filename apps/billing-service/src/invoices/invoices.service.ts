import { Injectable, Logger, Optional, ConflictException, NotFoundException } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { randomInt } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceQueryDto } from '@app/common/dto/billing/invoice-query.dto';
import { PayInvoiceDto } from '@app/common/dto/billing/pay-invoice.dto';
import { InvoiceStatus, Prisma, type LedgerStatus, type LedgerType } from '@prisma/client-billing';
import { PaymentsService } from '../payments/payments.service';
import { OutboxService, InboxService, BillingEventPatterns, EventEnvelope } from '@app/common';
import { BillingProjectionProducerService } from '../projections/billing-projection-producer.service';
import { RefundReservationService } from '../commands/refund-reservation.service';

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    private readonly inboxService: InboxService,
    @Optional() private readonly paymentsService?: PaymentsService,
    @Optional() private readonly syncProducer?: BillingProjectionProducerService,
    @Optional() private readonly refundReservationService?: RefundReservationService,
  ) { }

  // ─── Provider: danh sách hóa đơn ─────────────────────────────────────────
  async findInvoices(providerId: string, query: InvoiceQueryDto) {
    const where: Prisma.InvoiceWhereInput = {
      providerId,
    };

    if (query.status) {
      where.status = query.status as any;
    }

    if (query.search) {
      const orConditions: Prisma.InvoiceWhereInput[] = [
        { invoiceNumber: { contains: query.search, mode: 'insensitive' } },
      ];
      if (query.contractIds?.length) {
        orConditions.push({ contractId: { in: query.contractIds } });
      }
      if (query.customerIds?.length) {
        orConditions.push({ customerId: { in: query.customerIds } });
      }
      where.OR = orConditions;
    } else {
      if (query.contractIds?.length) {
        where.contractId = { in: query.contractIds };
      }
      if (query.customerIds?.length) {
        where.customerId = { in: query.customerIds };
      }
    }

    const page = query.page ? Number(query.page) : 1;
    const limit = query.limit ? Number(query.limit) : 10;
    const skip = (page - 1) * limit;
    const orderBy = this.resolveInvoiceOrderBy(query.sortBy);

    const [total, data] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where, skip, take: limit,
        orderBy,
        include: { items: true, payments: true },
      }),
    ]);

    return { data, total, page, limit };
  }

  private resolveInvoiceOrderBy(
    sortBy?: string,
  ): Prisma.InvoiceOrderByWithRelationInput | Prisma.InvoiceOrderByWithRelationInput[] {
    if (!sortBy?.trim()) {
      return { createdAt: 'desc' };
    }

    const [rawField, rawDirection] = sortBy.trim().split(':');
    const direction: Prisma.SortOrder = rawDirection?.toLowerCase() === 'asc' ? 'asc' : 'desc';

    switch (rawField) {
      case 'total':
        return [{ total: direction }, { createdAt: 'desc' }];
      case 'updatedAt':
        return [{ updatedAt: direction }, { createdAt: 'desc' }];
      case 'createdAt':
        return { createdAt: direction };
      default:
        return { createdAt: 'desc' };
    }
  }

  async getRevenueSummary(providerId: string) {
    const totals = await this.prisma.ledger.groupBy({
      by: ['type', 'status'],
      where: { providerId },
      _sum: { amount: true },
    });

    const sum = (type: LedgerType, statuses: LedgerStatus[]) =>
      totals
        .filter((row) => row.type === type && statuses.includes(row.status))
        .reduce((value, row) => value + Number(row._sum.amount ?? 0), 0);

    const collected = sum('INCOME', ['SUCCEEDED']);
    const heldDeposit = sum('DEPOSIT', ['SUCCEEDED']);
    const sent = sum('PAYOUT', ['SUCCEEDED']);
    const refunded = sum('REFUND', ['SUCCEEDED']);
    const reserved = sum('PAYOUT', ['PENDING', 'PROCESSING', 'UNKNOWN']);
    const pendingRefund = sum('REFUND', ['PENDING', 'PROCESSING', 'UNKNOWN']);
    const recoveryTotals = await this.prisma.settlementAdjustment.aggregate({
      where: { providerId },
      _sum: { providerRecoveryAmount: true, providerRecoveredAmount: true },
    });
    const providerRecoveryOutstanding = Math.max(
      0,
      Number(recoveryTotals._sum.providerRecoveryAmount ?? 0) -
        Number(recoveryTotals._sum.providerRecoveredAmount ?? 0),
    );

    return {
      currency: 'VND',
      totalCollected: collected,
      totalCustomerPaid: collected + heldDeposit,
      heldDeposit,
      totalSent: sent,
      totalRefunded: refunded,
      pendingRefund,
      providerRecoveryOutstanding,
      pendingPayout: reserved,
      availableBalance: Math.max(0, collected - sent - refunded - reserved - pendingRefund),
    };
  }

  async getRevenueTransactions(
    providerId: string,
    query: {
      page?: number;
      limit?: number;
      type?: string;
      status?: string;
      search?: string;
    },
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 10));
    const search = query.search?.trim();
    const where: Prisma.LedgerWhereInput = {
      providerId,
      ...(query.type ? { type: query.type as LedgerType } : {}),
      ...(query.status ? { status: query.status as LedgerStatus } : {}),
      ...(search
        ? {
          OR: [
            { referenceId: { contains: search, mode: 'insensitive' } },
            {
              invoice: {
                is: {
                  invoiceNumber: { contains: search, mode: 'insensitive' },
                },
              },
            },
          ],
        }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.ledger.count({ where }),
      this.prisma.ledger.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          invoice: {
            select: { id: true, invoiceNumber: true, customerId: true },
          },
          payoutBatch: {
            select: { id: true, batchId: true, status: true },
          },
        },
      }),
    ]);

    return {
      data: rows.map((row) => ({ ...row, amount: Number(row.amount) })),
      total,
      page,
      limit,
    };
  }

  // ─── Provider: tổng nợ đọng theo hợp đồng ─────────────────────────────────
  async findOutstandingTotals(providerId: string, contractIds: string[]): Promise<Record<string, number>> {
    if (contractIds.length === 0) return {};

    const totals = await this.prisma.invoice.groupBy({
      by: ['contractId'],
      where: { providerId, contractId: { in: contractIds }, status: { in: ['UNPAID', 'OVERDUE'] } },
      _sum: { total: true },
    });
    return Object.fromEntries(totals.flatMap((total) =>
      total.contractId ? [[total.contractId, Number(total._sum.total ?? 0)] as const] : [],
    ));
  }

  // ─── Provider: thống kê tổng quan dashboard ──────────────────────────────
  async getDashboardStats(providerId: string) {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    const [monthlyInvoices, unpaidInvoices, allTimeInvoices, allTimePaidInvoices, revenueSummary] = await Promise.all([
      this.prisma.invoice.aggregate({
        where: {
          providerId,
          status: 'PAID',
          updatedAt: {
            gte: startOfMonth,
            lte: endOfMonth,
          },
        },
        _sum: { total: true },
        _count: { id: true },
      }),
      this.prisma.invoice.aggregate({
        where: {
          providerId,
          status: { in: ['UNPAID', 'OVERDUE'] },
        },
        _sum: { total: true },
        _count: { id: true },
      }),
      this.prisma.invoice.aggregate({
        where: { providerId },
        _sum: { total: true },
        _count: { id: true },
      }),
      this.prisma.invoice.aggregate({
        where: { providerId, status: 'PAID' },
        _sum: { total: true },
        _count: { id: true },
      }),
      this.getRevenueSummary(providerId).catch(() => null),
    ]);

    const monthlyRevenue = Number(monthlyInvoices._sum.total ?? 0);

    const unpaidRevenue = Number(unpaidInvoices._sum.total ?? 0);
    const allTimeInvoiceTotal = Number(allTimeInvoices._sum.total ?? 0);
    const allTimePaidInvoiceTotal = Number(allTimePaidInvoices._sum.total ?? 0);
    const ledgerCollected = Number(revenueSummary?.totalCollected ?? 0);

    const allTimePaidRevenue = Math.max(allTimePaidInvoiceTotal, ledgerCollected);
    const allTimeRevenue = Math.max(allTimeInvoiceTotal, allTimePaidRevenue + unpaidRevenue);

    return {
      monthlyRevenue,
      unpaidRevenue,
      allTimeRevenue,
      allTimePaidRevenue,
      totalInvoicesCount: allTimeInvoices._count.id ?? 0,
      paidInvoicesCount: allTimePaidInvoices._count.id ?? 0,
      unpaidInvoicesCount: unpaidInvoices._count.id ?? 0,
      totalCollected: revenueSummary?.totalCollected ?? allTimePaidRevenue,
      totalSent: revenueSummary?.totalSent ?? 0,
      availableBalance:
        revenueSummary?.availableBalance ?? Math.max(0, allTimePaidRevenue - (revenueSummary?.totalSent ?? 0)),
      pendingPayout: revenueSummary?.pendingPayout ?? 0,
    };
  }

  // ─── Provider: thanh toán hóa đơn (Idempotent & Concurrency Safe) ────────
  async payInvoice(
    providerId: string,
    invoiceId: string,
    dto: PayInvoiceDto,
    idempotencyKey: string,
  ) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, providerId },
    });
    if (!invoice) throw new RpcException(new NotFoundException('Không tìm thấy hóa đơn'));

    if (idempotencyKey) {
      const previousPayment = await this.prisma.payment.findUnique({
        where: { paymentLinkId: idempotencyKey },
      });
      if (previousPayment) {
        if (previousPayment.invoiceId === invoiceId) return previousPayment;
        throw new RpcException(new ConflictException('Idempotency-Key đã được dùng cho hóa đơn khác'));
      }
    }

    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          const currentInvoice = await tx.invoice.findFirst({
            where: { id: invoiceId, providerId },
            include: { payments: { where: { status: 'PENDING' }, select: { id: true } } },
          });
          if (!currentInvoice) throw new RpcException(new NotFoundException('Không tìm thấy hóa đơn'));
          if (currentInvoice.status === 'PAID') throw new RpcException(new ConflictException('Hóa đơn đã được thanh toán'));

          // Nếu có giao dịch online đang PENDING, đánh dấu FAILED để giải phóng hóa đơn
          if (currentInvoice.payments && currentInvoice.payments.length > 0) {
            await tx.payment.updateMany({
              where: { invoiceId, status: 'PENDING' },
              data: { status: 'FAILED' },
            });
          }

          const now = new Date();
          const updated = await tx.invoice.updateMany({
            where: { id: invoiceId, providerId, status: { in: ['UNPAID', 'OVERDUE'] } },
            data: { status: 'PAID', revision: { increment: 1 }, updatedAt: now },
          });
          if (updated.count !== 1) {
            throw new RpcException(new ConflictException('Hóa đơn không còn ở trạng thái có thể thanh toán'));
          }

          const payment = await tx.payment.create({
            data: {
              invoiceId,
              paymentMethod: 'CASH',
              paymentLinkId: idempotencyKey || null,
              status: 'SUCCESS',
              paidAt: now,
              createdAt: now,
            },
          });

          let requiredPaymentsComplete = false;
          if (
            currentInvoice.contractId &&
            ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'].includes(currentInvoice.purpose)
          ) {
            const requiredInvoices = await tx.invoice.aggregate({
              where: {
                contractId: currentInvoice.contractId,
                purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
                status: { not: 'CANCELLED' },
              },
              _max: { requiredPaymentCount: true },
            });
            const paidRequiredInvoiceCount = await tx.invoice.count({
              where: {
                contractId: currentInvoice.contractId,
                purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
                status: 'PAID',
              },
            });
            requiredPaymentsComplete =
              paidRequiredInvoiceCount >= (requiredInvoices._max.requiredPaymentCount ?? 1);
          }

          // Phát sự kiện hóa đơn đã thanh toán; luồng hợp đồng chỉ kích hoạt khi cờ bắt buộc đã đủ.
          if (currentInvoice.contractId) {
            await this.outboxService.publishLocal(tx, {
              eventType: BillingEventPatterns.INVOICE_PAID,
              aggregateType: 'INVOICE',
              aggregateId: invoiceId,
              aggregateRevision: (currentInvoice.revision || 1) + 1,
              orderingKey: currentInvoice.contractId,
              payload: {
                invoiceId,
                invoiceNumber: currentInvoice.invoiceNumber,
                contractId: currentInvoice.contractId,
                customerId: currentInvoice.customerId,
                providerId,
                purpose: currentInvoice.purpose,
                status: 'PAID',
                total: Number(currentInvoice.total),
                paidAmount: Number(currentInvoice.total),
                amount: Number(currentInvoice.total),
                requiredPaymentsComplete,
                paymentMethod: 'CASH',
                paidAt: now,
              },
            });
          } else {
            await this.syncProducer?.enqueueInvoiceSummarySynced(tx, {
              id: currentInvoice.id,
              contractId: currentInvoice.contractId,
              providerId,
              customerId: currentInvoice.customerId,
              purpose: currentInvoice.purpose,
              status: 'PAID',
              total: currentInvoice.total,
              paidAmount: Number(currentInvoice.total),
              paidAt: now,
              revision: (currentInvoice.revision || 1) + 1,
            });
          }

          return { payment, contractId: currentInvoice.contractId };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );

      return result.payment;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        if (idempotencyKey) {
          const duplicate = await this.prisma.payment.findUnique({ where: { paymentLinkId: idempotencyKey } });
          if (duplicate?.invoiceId === invoiceId) return duplicate;
        }
      }
      throw error;
    }
  }

  // ─── Provider: biểu đồ tăng trưởng 6 tháng ───────────────────────────────
  async getRevenueGrowth(providerId: string) {
    const now = new Date();
    const months = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - (5 - i), 1);
      return { monthIndex: d.getMonth(), year: d.getFullYear(), label: `T${d.getMonth() + 1}` };
    });

    const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1, 0, 0, 0, 0);

    const paidInvoices = await this.prisma.invoice.findMany({
      where: {
        providerId,
        status: 'PAID',
        OR: [
          { updatedAt: { gte: sixMonthsAgo } },
          { createdAt: { gte: sixMonthsAgo } },
        ],
      },
      select: { total: true, updatedAt: true, createdAt: true },
    });

    return months.map((m) => {
      const total = paidInvoices
        .filter((inv) => {
          const targetDate = inv.updatedAt || inv.createdAt;
          return targetDate.getMonth() === m.monthIndex && targetDate.getFullYear() === m.year;
        })
        .reduce((sum, inv) => sum + Number(inv.total), 0);
      return { month: m.label, total };
    });
  }

  // ─── Provider: phân bổ tuổi nợ ───────────────────────────────────────────
  async getInvoiceAging(providerId: string) {
    const stats = await this.prisma.invoice.groupBy({
      by: ['status'],
      where: { providerId },
      _sum: { total: true },
    });

    let paidAmount = 0;
    let unpaidAmount = 0;
    let overdueAmount = 0;

    stats.forEach((s) => {
      const amount = Number(s._sum.total ?? 0);
      if (s.status === 'PAID') paidAmount = amount;
      if (s.status === 'UNPAID') unpaidAmount = amount;
      if (s.status === 'OVERDUE') overdueAmount = amount;
    });

    const totalAmount = paidAmount + unpaidAmount + overdueAmount;
    if (totalAmount === 0) {
      return {
        paid: 0,
        unpaid: 0,
        overdue: 0,
        paidAmount: 0,
        unpaidAmount: 0,
        overdueAmount: 0,
        totalAmount: 0,
      };
    }

    const paidPct = Math.round((paidAmount / totalAmount) * 100);
    const unpaidPct = Math.round((unpaidAmount / totalAmount) * 100);
    const overduePct = Math.max(0, 100 - paidPct - unpaidPct);

    return {
      paid: paidPct,
      unpaid: unpaidPct,
      overdue: overduePct,
      paidAmount,
      unpaidAmount,
      overdueAmount,
      totalAmount,
    };
  }

  // ─── Provider: lịch sử hoạt động thanh toán & công tơ gần nhất ─────────────
  async getRecentPayments(providerId: string) {
    const paymentPromise = this.prisma.payment.findMany({
      where: {
        invoice: { providerId },
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: {
        id: true,
        status: true,
        paidAt: true,
        createdAt: true,
        invoice: { select: { invoiceNumber: true } },
      },
    });

    const readingPromise = this.prisma.meterReading
      ? this.prisma.meterReading.findMany({
        where: {
          meter: { providerId },
          status: 'VALID',
        },
        orderBy: { createdAt: 'desc' },
        take: 2,
        select: {
          id: true,
          value: true,
          createdAt: true,
          meter: { select: { name: true, unit: true } },
        },
      })
      : Promise.resolve([]);

    const overduePromise = this.prisma.invoice
      ? this.prisma.invoice.findMany({
        where: {
          providerId,
          status: 'OVERDUE',
        },
        orderBy: { updatedAt: 'desc' },
        take: 2,
        select: {
          id: true,
          invoiceNumber: true,
          total: true,
          updatedAt: true,
          createdAt: true,
        },
      })
      : Promise.resolve([]);

    const [payments, readings, overdueInvoices] = await Promise.all([paymentPromise, readingPromise, overduePromise]);

    const paymentActivities = payments.map((p) => {
      let title = 'Thanh toán thành công';
      let color = '#10B981';

      if (p.status === 'FAILED') {
        title = 'Thanh toán thất bại';
        color = '#EF4444';
      } else if (p.status === 'PENDING') {
        title = 'Giao dịch đang xử lý';
        color = '#F59E0B';
      }

      return {
        id: p.id,
        type: 'PAYMENT',
        title,
        description: `HĐ số ${p.invoice?.invoiceNumber || ''}`,
        timestamp: p.paidAt || p.createdAt,
        color,
        actionUrl: '/provider/billing',
      };
    });

    const readingActivities = (readings || []).map((r) => ({
      id: r.id,
      type: 'METER',
      title: 'Đã ghi chỉ số công tơ',
      description: `${r.meter?.name || 'Công tơ'}: ${Number(r.value)} ${r.meter?.unit || ''}`,
      timestamp: r.createdAt,
      color: '#06B6D4',
      actionUrl: '/provider/meters',
    }));

    const overdueActivities = (overdueInvoices || []).map((inv) => ({
      id: inv.id,
      type: 'INVOICE_OVERDUE',
      title: 'Hóa đơn quá hạn thanh toán',
      description: `HĐ số ${inv.invoiceNumber} • Nợ: ${Number(inv.total).toLocaleString('vi-VN')}đ`,
      timestamp: inv.updatedAt || inv.createdAt,
      color: '#EF4444',
      actionUrl: '/provider/billing',
    }));

    return [...paymentActivities, ...readingActivities, ...overdueActivities]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 5);
  }

  // ─── Customer: danh sách hóa đơn ─────────────────────────────────────────
  // async findCustomerInvoices(customerId: string, query: InvoiceQueryDto) {
  //   const where: Prisma.InvoiceWhereInput = { customerId };
  //   if (query.status) where.status = query.status as any;
  //   if (query.search) where.invoiceNumber = { contains: query.search, mode: 'insensitive' };

  //   const page  = query.page  ? Number(query.page)  : 1;
  //   const limit = query.limit ? Number(query.limit) : 10;
  //   const skip  = (page - 1) * limit;

  //   const [total, data] = await Promise.all([
  //     this.prisma.invoice.count({ where }),
  //     this.prisma.invoice.findMany({
  //       where, skip, take: limit,
  //       orderBy: { createdAt: 'desc' },
  //       include: { items: true, payments: true },
  //     }),
  //   ]);

  //   return { data, total, page, limit };
  // }

  // ─── Customer: chi tiết hóa đơn ──────────────────────────────────────────
  // async findOneCustomerInvoice(customerId: string, invoiceId: string) {
  //   const invoice = await this.prisma.invoice.findFirst({
  //     where: { id: invoiceId, customerId },
  //     include: { items: true, payments: true },
  //   });
  //   if (!invoice) throw new RpcException(new NotFoundException('Invoice not found'));
  //   return invoice;
  // }

  // ─── Customer: thanh toán hóa đơn ────────────────────────────────────────
  // async customerPayInvoice(
  //   customerId: string,
  //   invoiceId: string,
  //   dto: PayInvoiceDto,
  //   ipAddr?: string,
  // ) {
  //   const invoice = await this.prisma.invoice.findFirst({
  //     where: { id: invoiceId, customerId },
  //     include: { payments: true },
  //   });
  //   if (!invoice) throw new RpcException(new NotFoundException('Invoice not found'));
  //   if (invoice.status === 'PAID')
  //     throw new RpcException(new ConflictException('Invoice is already paid'));

  //   return this.processPayment(invoice, dto, ipAddr);
  // }



  // ─── Provider: nhắc nợ hóa đơn ───────────────────────────────────────────
  async remindInvoice(providerId: string, invoiceId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, providerId },
      select: {
        id: true,
        invoiceNumber: true,
        total: true,
        status: true,
        customerId: true,
        contractId: true,
      },
    });
    if (!invoice) {
      throw new RpcException(new NotFoundException('Không tìm thấy hóa đơn'));
    }
    if (invoice.status === 'PAID') {
      throw new RpcException(new ConflictException('Hóa đơn đã được thanh toán, không cần nhắc nợ'));
    }
    return {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      total: Number(invoice.total),
      customerId: invoice.customerId,
      contractId: invoice.contractId,
      status: invoice.status,
    };
  }

  /**
   * Xử lý sự kiện Hợp đồng bị hủy (contract.cancelled.v1) từ Contract Service thông qua Inbox (Saga Step)
   */
  async handleContractCancelledEvent(envelope: EventEnvelope<{
    contractId: string;
    customerId?: string;
    cancellationInitiator?: string;
  }>) {
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName: 'billing-contract-cancelled-consumer',
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const contractId = envelope.payload?.contractId || envelope.aggregateId;
      if (contractId) {
        await this.prisma.$transaction(async (tx) => {
          // W0-01 + Wave 5: Soft-cancel Invoice (giữ paymentLinkId cho webhook PayOS đến trễ) và phát billing.invoice_cancelled.v1
          const now = new Date();
          const invoices = await tx.invoice.findMany({
            where: { contractId, status: { in: ['UNPAID', 'OVERDUE'] } },
            select: {
              id: true,
              invoiceNumber: true,
              contractId: true,
              providerId: true,
              customerId: true,
              purpose: true,
              total: true,
              revision: true,
            },
          });
          const ids = invoices.map((invoice) => invoice.id);
          if (ids.length > 0) {
            await tx.invoice.updateMany({
              where: { id: { in: ids }, status: { in: ['UNPAID', 'OVERDUE'] } },
              data: {
                status: 'CANCELLED',
                voidedAt: now,
                voidReason: 'CONTRACT_CANCELLED',
                revision: { increment: 1 },
                updatedAt: now,
              },
            });
            for (const inv of invoices) {
              await this.outboxService.publishLocal(tx, {
                eventType: BillingEventPatterns.INVOICE_CANCELLED,
                aggregateType: 'Invoice',
                aggregateId: inv.id,
                aggregateRevision: (inv.revision || 1) + 1,
                orderingKey: inv.contractId || inv.id,
                payload: {
                  invoiceId: inv.id,
                  invoiceNumber: inv.invoiceNumber,
                  contractId: inv.contractId,
                  providerId: inv.providerId,
                  customerId: inv.customerId,
                  purpose: inv.purpose,
                  status: 'CANCELLED',
                  total: Number(inv.total),
                  voidedAt: now.toISOString(),
                  voidReason: 'CONTRACT_CANCELLED',
                },
              });
            }
          }

          if (envelope.payload?.cancellationInitiator !== 'CUSTOMER') return;

          // Hoàn mọi khoản trả trước/đặt cọc đã thu. Với trả trước, hủy lịch
          // chi để các tranche chưa thanh toán không còn được đưa vào payout.
          const paidUpfrontInvoices = await tx.invoice.findMany({
            where: {
              contractId,
              purpose: { in: ['CONTRACT_PREPAYMENT', 'CONTRACT_DEPOSIT'] },
              status: 'PAID',
            },
            select: {
              id: true,
              providerId: true,
              customerId: true,
              purpose: true,
              payments: {
                where: { status: 'SUCCESS' },
                select: { paymentMethod: true },
              },
            },
          });
          for (const invoice of paidUpfrontInvoices) {
            if (!invoice.customerId) {
              throw new Error(`Paid upfront invoice ${invoice.id} has no customerId.`);
            }
            const sourceType = invoice.purpose === 'CONTRACT_DEPOSIT' ? 'DEPOSIT' : 'INCOME';
            const receivedLedger = await tx.ledger.findFirst({
              where: { invoiceId: invoice.id, type: sourceType, status: 'SUCCEEDED' },
              orderBy: { completedAt: 'desc' },
              select: { amount: true },
            });
            const refundAmount = Number(receivedLedger?.amount ?? 0);
            if (!Number.isSafeInteger(refundAmount) || refundAmount <= 0) {
              if (invoice.payments?.some((p) => p.paymentMethod === 'CASH')) {
                this.logger.warn(
                  `Paid upfront invoice ${invoice.id} was collected via direct CASH; skipping platform PayOS refund ledger.`,
                );
                continue;
              }
              throw new Error(`Paid upfront invoice ${invoice.id} has no valid successful ${sourceType} ledger.`);
            }

            if (invoice.purpose === 'CONTRACT_PREPAYMENT') {
              const plan = await tx.settlementPlan.findUnique({
                where: { invoiceId: invoice.id },
                select: { id: true },
              });
              if (plan) {
                await tx.settlementTranche.updateMany({
                  where: {
                    settlementPlanId: plan.id,
                    status: { in: ['SCHEDULED', 'RESERVED'] },
                  },
                  data: { status: 'CANCELLED', reservedAt: null },
                });
                await tx.settlementPlan.updateMany({
                  where: { id: plan.id, status: { not: 'CANCELLED' } },
                  data: { status: 'CANCELLED' },
                });
              }
            }

            const referenceId = `CUSTOMER_CANCEL_REFUND:${contractId}:${invoice.id}`;
            const existingRefund = await tx.ledger.findUnique({ where: { referenceId }, select: { id: true } });
            if (existingRefund) continue;
            await tx.ledger.create({
              data: {
                providerId: invoice.providerId,
                customerId: invoice.customerId,
                invoiceId: invoice.id,
                type: 'REFUND',
                amount: refundAmount,
                currency: 'VND',
                status: 'PENDING',
                referenceId,
                idempotencyKey: `customer-refund:${referenceId}:0`,
                errorMessage: `Hoàn tiền ${invoice.purpose === 'CONTRACT_DEPOSIT' ? 'đặt cọc' : 'trả trước'} do khách hàng hủy hợp đồng đang chờ ngày bắt đầu.`,
              },
            });
          }
        });
      }
      await this.inboxService.markProcessed(this.prisma, 'billing-contract-cancelled-consumer', envelope.id);
    } catch (error) {
      await this.inboxService.markFailed(this.prisma, 'billing-contract-cancelled-consumer', envelope.id);
      throw error;
    }
  }

  /**
   * Xử lý sự kiện Kích hoạt hợp đồng thất bại (contract.activation_failed.v1)
   * Treo hoàn tiền và bù trừ công nợ (Saga Compensation Step)
   */
  async handleContractActivationFailedEvent(envelope: EventEnvelope<{ contractId: string; invoiceId?: string; reason?: string }>) {
    const consumerName = 'billing-contract-activation-failed-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const { contractId, invoiceId, reason } = envelope.payload || {};
      const targetInvoiceId = invoiceId || envelope.aggregateId;

      await this.prisma.$transaction(async (tx) => {
        let invoice = targetInvoiceId
          ? await tx.invoice.findUnique({ where: { id: targetInvoiceId }, include: { payments: true } })
          : null;

        if (!invoice && contractId) {
          invoice = await tx.invoice.findFirst({
            where: { contractId, status: 'PAID' },
            orderBy: { updatedAt: 'desc' },
            include: { payments: true },
          });
        }

        if (!invoice) return;
        if (invoice.status !== 'PAID') {
          return;
        }

        const paidIncome = await tx.ledger.findFirst({
          where: {
            invoiceId: invoice.id,
            type: 'INCOME',
            status: 'SUCCEEDED',
          },
          select: { amount: true },
        });
        const amountActuallyPaid = Number(paidIncome?.amount ?? invoice.total);

        const nextRevision = (invoice.revision || 1) + 1;
        const updatedInvoice = await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            revision: nextRevision,
            updatedAt: new Date(),
          },
        });

        if (invoice.payments && invoice.payments.length > 0) {
          await tx.payment.updateMany({
            where: { invoiceId: invoice.id, status: 'SUCCESS' },
            data: { status: 'FAILED' },
          });
        }

        // P-2: Ghi nhận bút toán hoàn tiền treo vào bảng Ledger (status: PENDING)
        if (tx.ledger) {
          const existingRefundLedger = await tx.ledger.findFirst({
            where: { invoiceId: updatedInvoice.id, type: 'REFUND' },
          });
          if (!existingRefundLedger) {
            await tx.ledger.create({
              data: {
                providerId: updatedInvoice.providerId,
                invoiceId: updatedInvoice.id,
                type: 'REFUND',
                status: 'PENDING',
                amount: amountActuallyPaid,
                currency: 'VND',
                referenceId: `REFUND-${updatedInvoice.id}`,
                errorMessage: reason || 'Kích hoạt hợp đồng thất bại do không đủ chữ ký số hợp lệ.',
              },
            });
          }
        }

        const settlementPlan = await tx.settlementPlan.findUnique({
          where: { invoiceId: updatedInvoice.id },
          include: { tranches: true },
        });
        if (settlementPlan) {
          const basisAmount = Number(paidIncome?.amount ?? settlementPlan.grossPaidAmount);
          const priorProviderPayouts = await tx.ledger.aggregate({
            where: {
              invoiceId: updatedInvoice.id,
              type: 'PAYOUT',
              status: 'SUCCEEDED',
            },
            _sum: { amount: true },
          });
          const alreadyPaidToProvider = Math.min(
            basisAmount,
            Number(priorProviderPayouts._sum.amount ?? 0),
          );
          const adjustmentReference = `REFUND_ADJUSTMENT:${updatedInvoice.id}`;
          const existingAdjustment = await tx.settlementAdjustment.findUnique({
            where: { referenceId: adjustmentReference },
          });
          if (!existingAdjustment) {
            await tx.settlementAdjustment.create({
              data: {
                settlementPlan: { connect: { id: settlementPlan.id } },
                invoiceId: updatedInvoice.id,
                providerId: updatedInvoice.providerId,
                type: 'CUSTOMER_REFUND',
                basisAmount,
                ratePercent: 100,
                amount: basisAmount,
                providerRecoveryAmount: alreadyPaidToProvider,
                providerRecoveredAmount: 0,
                status: alreadyPaidToProvider > 0 ? 'PENDING' : 'SUCCEEDED',
                referenceId: adjustmentReference,
                reason: reason || 'Hoàn toàn bộ khoản khách đã thanh toán do hợp đồng không được kích hoạt.',
                completedAt: alreadyPaidToProvider > 0 ? null : new Date(),
              },
            });
          }
          await tx.settlementTranche.updateMany({
            where: {
              settlementPlanId: settlementPlan.id,
              status: 'SCHEDULED',
            },
            data: { status: 'CANCELLED' },
          });
          await tx.settlementPlan.update({
            where: { id: settlementPlan.id },
            data: { status: 'CANCELLED' },
          });
        }

        await this.outboxService.publishLocal(tx, {
          aggregateType: 'Invoice',
          aggregateId: updatedInvoice.id,
          aggregateRevision: nextRevision,
          eventType: BillingEventPatterns.REFUND_REQUESTED,
          payload: {
            invoiceId: updatedInvoice.id,
            invoiceNumber: updatedInvoice.invoiceNumber,
            contractId: updatedInvoice.contractId,
            customerId: updatedInvoice.customerId,
            providerId: updatedInvoice.providerId,
            amount: amountActuallyPaid,
            reason: reason || 'Kích hoạt hợp đồng thất bại do không đủ chữ ký số hợp lệ.',
            status: 'REFUND_PENDING',
            actionRequired: 'OPEN_DISPUTE_TICKET',
            refundRequestedAt: new Date().toISOString(),
          },
        });
        await this.syncProducer?.enqueueInvoiceSummarySynced(tx, updatedInvoice);
      });

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (error) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw error;
    }
  }

  /**
   * Xử lý sự kiện Phạt vi phạm (violation.fine_imposed.v1) từ Contract Service
   * Tự động sinh hóa đơn công nợ phạt (UNPAID)
   */
  async handleViolationFineImposedEvent(envelope: EventEnvelope<{
    violationCaseId: string;
    contractId?: string;
    purpose?: string;
    providerId: string;
    customerId: string;
    liablePartyType?: 'CUSTOMER' | 'PROVIDER';
    liablePartyId?: string;
    fineAmount?: number;
    reason?: string;
  }>) {
    const consumerName = 'billing-violation-fine-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const { violationCaseId, contractId, providerId, customerId, liablePartyType, liablePartyId, fineAmount, reason } = envelope.payload || {};
      const amount = Number(fineAmount);
      if (!violationCaseId || !providerId || !customerId || !Number.isFinite(amount) || amount <= 0) {
        throw new Error('Dữ liệu lập hóa đơn phạt vi phạm không hợp lệ.');
      }
      if (liablePartyType === 'PROVIDER' || (liablePartyId && liablePartyId !== customerId)) {
        throw new Error('Billing hiện chỉ hỗ trợ hóa đơn phạt khách hàng; từ chối sự kiện để tránh lập hóa đơn sai đối tượng.');
      }

      const now = new Date();
      const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const invoiceNumber = `HDPT-${month}-${String(randomInt(1, 100000)).padStart(5, '0')}`;
        try {
          await this.prisma.$transaction(async (tx) => {
            // Mỗi vụ việc chỉ có tối đa một hóa đơn phạt, an toàn khi event được phát lại.
            const existingFine = await tx.invoice.findFirst({ where: { violationCaseId, purpose: 'VIOLATION_FINE' } });
            if (existingFine) return;

            const invoice = await tx.invoice.create({
              data: {
                invoiceNumber,
                providerId,
                customerId,
                contractId: contractId || null,
                violationCaseId,
                total: amount,
                status: 'UNPAID',
                purpose: 'VIOLATION_FINE',
                revision: 1,
                createdAt: now,
                updatedAt: now,
                items: {
                  create: [
                    {
                      quantity: 1,
                      unit: 'Lần phạt',
                      unitPrice: amount,
                      amount: amount,
                      createdAt: now,
                    },
                  ],
                },
              },
            });

            await this.outboxService.publishLocal(tx, {
              aggregateType: 'Invoice',
              aggregateId: invoice.id,
              aggregateRevision: 1,
              eventType: BillingEventPatterns.FINE_INVOICE_CREATED,
              payload: {
                invoiceId: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
                contractId: invoice.contractId,
                customerId: invoice.customerId,
                providerId: invoice.providerId,
                total: amount,
                violationCaseId,
                reason,
              },
            });
            await this.syncProducer?.enqueueInvoiceSummarySynced(tx, invoice);
          });
          break;
        } catch (error) {
          // Nếu event đồng thời đã tạo hóa đơn thì xử lý như thành công;
          // nếu chỉ trùng invoiceNumber thì thử lại với mã ngẫu nhiên mới.
          const existingFine = await this.prisma.invoice.findFirst({
            where: { violationCaseId, purpose: 'VIOLATION_FINE' },
            select: { id: true },
          });
          if (existingFine) break;

          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && attempt < 4) {
            continue;
          }
          throw error;
        }
      }

      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (error) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw error;
    }
  }

  /**
   * Read-only billing summary for a contract (used by AI Dispute Copilot tool get_contract_billing_summary).
   */
  async getContractBillingSummary(contractId: string, providerId?: string) {
    if (!contractId) {
      return {
        contractId: null,
        totalInvoices: 0,
        paidCount: 0,
        unpaidCount: 0,
        overdueCount: 0,
        totalPaidAmount: 0,
        totalUnpaidAmount: 0,
        totalOverdueAmount: 0,
        recentInvoices: [],
      };
    }

    const invoices = await this.prisma.invoice.findMany({
      where: {
        contractId,
        ...(providerId ? { providerId } : {}),
      },
      select: {
        id: true,
        invoiceNumber: true,
        total: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    let paidCount = 0;
    let unpaidCount = 0;
    let overdueCount = 0;
    let totalPaidAmount = 0;
    let totalUnpaidAmount = 0;
    let totalOverdueAmount = 0;

    for (const inv of invoices) {
      const amount = Number(inv.total || 0);
      if (inv.status === 'PAID') {
        paidCount++;
        totalPaidAmount += amount;
      } else if (inv.status === 'OVERDUE') {
        overdueCount++;
        totalOverdueAmount += amount;
      } else if (inv.status === 'UNPAID') {
        unpaidCount++;
        totalUnpaidAmount += amount;
      }
    }

    return {
      contractId,
      totalInvoices: invoices.length,
      paidCount,
      unpaidCount,
      overdueCount,
      totalPaidAmount,
      totalUnpaidAmount,
      totalOverdueAmount,
      recentInvoices: invoices.slice(0, 10).map((inv) => ({
        invoiceNumber: inv.invoiceNumber,
        status: inv.status,
        total: Number(inv.total || 0),
        createdAt: inv.createdAt,
      })),
    };
  }

  async handleViolationRefundRequestedEvent(envelope: EventEnvelope<{
    violationCaseId: string;
    contractId: string;
    invoiceId: string;
    customerId: string;
    amount: number;
    reason: string;
  }>) {
    const consumerName = 'billing-violation-refund-consumer';
    const claimed = await this.inboxService.claim(this.prisma, {
      consumerName,
      eventId: envelope.id,
      eventType: envelope.eventType,
      producer: envelope.source,
      orderingKey: envelope.orderingKey,
    });
    if (!claimed) return;

    try {
      const payload = envelope.payload;
      const amount = Number(payload?.amount);
      if (!payload?.violationCaseId || !payload?.invoiceId || !Number.isFinite(amount) || amount <= 0) {
        throw new Error('Dữ liệu yêu cầu hoàn tiền tranh chấp không hợp lệ.');
      }

      let reservedDest: { payoutDestinationRef?: string | null; payoutProfileVersion?: number | null } | null = null;
      if (
        this.refundReservationService &&
        (this.prisma as any)?.refundReservation?.findUnique
      ) {
        reservedDest = await this.refundReservationService.reserveRefund({
          invoiceId: payload.invoiceId,
          violationCaseId: payload.violationCaseId,
          customerId: payload.customerId,
          amount,
          idempotencyKey: `DISPUTE-REFUND:${payload.violationCaseId}`,
        });
      }

      await this.prisma.$transaction(async (tx) => {
        const invoice = await tx.invoice.findFirst({
          where: {
            id: payload.invoiceId,
            contractId: payload.contractId,
            customerId: payload.customerId,
            status: 'PAID',
          },
          include: { ledgerEntries: { where: { type: 'REFUND', status: { in: ['PENDING', 'PROCESSING', 'UNKNOWN', 'SUCCEEDED'] } } } },
        });
        if (!invoice) throw new Error('Không tìm thấy hóa đơn đã thanh toán phù hợp để hoàn tiền.');
        const alreadyRefunded = invoice.ledgerEntries.reduce((sum, entry) => sum + Number(entry.amount), 0);
        if (amount > Number(invoice.total) - alreadyRefunded) {
          throw new Error('Số tiền hoàn vượt quá số tiền còn có thể hoàn của hóa đơn.');
        }

        const referenceId = `DISPUTE-REFUND-${payload.violationCaseId}`;
        const existing = await tx.ledger.findUnique({ where: { referenceId } });
        if (existing) return;
        const now = new Date();
        await tx.ledger.create({
          data: {
            providerId: invoice.providerId,
            invoiceId: invoice.id,
            customerId: payload.customerId,
            violationCaseId: payload.violationCaseId,
            type: 'REFUND',
            status: 'PENDING',
            amount,
            currency: 'VND',
            referenceId,
            idempotencyKey: referenceId,
            payoutDestinationRef: reservedDest?.payoutDestinationRef ?? null,
            payoutProfileVersion: reservedDest?.payoutProfileVersion ?? null,
            errorMessage: payload.reason,
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.outboxService.publishLocal(tx, {
          aggregateType: 'Invoice',
          aggregateId: invoice.id,
          aggregateRevision: invoice.revision,
          eventType: BillingEventPatterns.REFUND_REQUESTED,
          payload: {
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            contractId: invoice.contractId,
            customerId: invoice.customerId,
            providerId: invoice.providerId,
            violationCaseId: payload.violationCaseId,
            amount,
            reason: payload.reason,
            status: 'REFUND_PENDING',
            actionRequired: 'PROCESS_REFUND',
            refundRequestedAt: now.toISOString(),
          },
        });
      });
      await this.inboxService.markProcessed(this.prisma, consumerName, envelope.id);
    } catch (error) {
      await this.inboxService.markFailed(this.prisma, consumerName, envelope.id);
      throw error;
    }
  }

  // ─── Admin: danh sách hóa đơn toàn sàn (Read-only) ───────────────────────
  async validateDisputeRefund(input: {
    violationCaseId: string;
    contractId: string;
    invoiceId: string;
    customerId: string;
    amount: number;
  }) {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new RpcException({ statusCode: 400, message: 'Số tiền hoàn không hợp lệ.' });
    }
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: input.invoiceId, contractId: input.contractId, customerId: input.customerId, status: 'PAID' },
      include: { ledgerEntries: { where: { type: 'REFUND', status: { in: ['PENDING', 'PROCESSING', 'UNKNOWN', 'SUCCEEDED'] } } } },
    });
    if (!invoice) throw new RpcException({ statusCode: 404, message: 'Chỉ có thể hoàn tiền từ hóa đơn đã thanh toán thuộc hợp đồng này.' });
    const existing = await this.prisma.ledger.findUnique({ where: { referenceId: `DISPUTE-REFUND-${input.violationCaseId}` } });
    if (existing) return { valid: true, existing: true, amount: Number(existing.amount) };
    const alreadyRefunded = invoice.ledgerEntries.reduce((sum, entry) => sum + Number(entry.amount), 0);
    const refundableAmount = Number(invoice.total) - alreadyRefunded;
    if (amount > refundableAmount) {
      throw new RpcException({ statusCode: 400, message: `Số tiền hoàn vượt quá số dư có thể hoàn (${refundableAmount}).` });
    }
    return { valid: true, existing: false, refundableAmount };
  }

  async adminFindInvoices(query: {
    status?: string;
    providerId?: string;
    customerId?: string;
    contractId?: string;
    purpose?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  }) {
    const where: Prisma.InvoiceWhereInput = {};

    if (query.status) {
      where.status = query.status as any;
    }
    if (query.providerId) {
      where.providerId = query.providerId;
    }
    if (query.customerId) {
      where.customerId = query.customerId;
    }
    if (query.contractId) {
      where.contractId = query.contractId;
    }
    if (query.purpose) {
      where.purpose = query.purpose as any;
    }
    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) (where.createdAt as any).gte = new Date(query.from);
      if (query.to) (where.createdAt as any).lte = new Date(query.to);
    }

    const page = query.page ? Number(query.page) : 1;
    const limit = query.limit ? Number(query.limit) : 10;
    const skip = (page - 1) * limit;

    const [total, data] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where, skip, take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          items: true,
          ledgerEntries: {
            where: { type: 'REFUND' },
            select: { id: true, amount: true, status: true, referenceId: true, violationCaseId: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async adminPaidInvoicesByContract(contractId: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: {
        contractId,
        status: 'PAID',
        // Chỉ cho phép hoàn từ hóa đơn có kế hoạch và tranche chi trả.
        // Hóa đơn cọc không có settlement plan/tranche nên không thuộc luồng này.
        settlementPlan: { is: { tranches: { some: {} } } },
        ledgerEntries: { some: { type: 'INCOME', status: 'SUCCEEDED' } },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        ledgerEntries: {
          where: {
            OR: [
              { type: 'INCOME', status: 'SUCCEEDED' },
              { type: 'REFUND', status: { in: ['PENDING', 'PROCESSING', 'SUCCEEDED', 'UNKNOWN'] } },
            ],
          },
          select: { type: true, amount: true },
        },
      },
    });

    return invoices.map((invoice) => {
      const paidAmount = invoice.ledgerEntries
        .filter((entry) => entry.type === 'INCOME')
        .reduce((sum, entry) => sum + Number(entry.amount), 0);
      const refundAmount = invoice.ledgerEntries
        .filter((entry) => entry.type === 'REFUND')
        .reduce((sum, entry) => sum + Number(entry.amount), 0);
      return {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        total: Number(invoice.total),
        paidAmount,
        availableRefundAmount: Math.max(0, paidAmount - refundAmount),
        createdAt: invoice.createdAt,
      };
    }).filter((invoice) => invoice.availableRefundAmount > 0);
  }

  async getContractInvoiceSettlementStatus(contractId: string) {
    const [totalInvoices, paidInvoices, unsettledInvoices] = await Promise.all([
      this.prisma.invoice.count({ where: { contractId, status: { not: 'CANCELLED' } } }),
      this.prisma.invoice.count({ where: { contractId, status: 'PAID' } }),
      this.prisma.invoice.count({
        where: { contractId, status: { in: ['UNPAID', 'OVERDUE'] } },
      }),
    ]);

    return {
      contractId,
      totalInvoices,
      paidInvoices,
      unsettledInvoices,
      isSettled: totalInvoices > 0 && paidInvoices === totalInvoices && unsettledInvoices === 0,
    };
  }

  /**
   * Kiểm tra toàn bộ công nợ hóa đơn của một khách hàng đối với một nhà cung cấp.
   * Bao gồm mọi hóa đơn gắn customerId hoặc gắn các contractId thuộc cặp (providerId, customerId).
   */
  async getCustomerInvoiceSettlementStatus(
    providerId: string,
    customerId: string,
    contractIds: string[] = [],
  ) {
    const normalizedProviderId = typeof providerId === 'string' ? providerId.trim() : '';
    const normalizedCustomerId = typeof customerId === 'string' ? customerId.trim() : '';
    if (!normalizedProviderId || !normalizedCustomerId) {
      throw new RpcException({
        statusCode: 400,
        message: 'Thiếu providerId hoặc customerId để kiểm tra công nợ khách hàng.',
      });
    }

    const normalizedContractIds = Array.isArray(contractIds)
      ? [...new Set(contractIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
      : [];

    const scopeWhere: Prisma.InvoiceWhereInput =
      normalizedContractIds.length > 0
        ? {
            providerId: normalizedProviderId,
            OR: [
              { customerId: normalizedCustomerId },
              { contractId: { in: normalizedContractIds } },
            ],
          }
        : {
            providerId: normalizedProviderId,
            customerId: normalizedCustomerId,
          };

    const [totalInvoices, paidInvoices, unsettledInvoices] = await Promise.all([
      this.prisma.invoice.count({ where: scopeWhere }),
      this.prisma.invoice.count({ where: { ...scopeWhere, status: 'PAID' } }),
      this.prisma.invoice.count({
        where: { ...scopeWhere, status: { in: ['UNPAID', 'OVERDUE'] } },
      }),
    ]);

    return {
      providerId: normalizedProviderId,
      customerId: normalizedCustomerId,
      totalInvoices,
      paidInvoices,
      unsettledInvoices,
      isSettled: unsettledInvoices === 0,
    };
  }

  // ─── Admin: thống kê hóa đơn toàn sàn (dashboard) ────────────────────────
  async adminGetStats() {
    const [total, unpaid, overdue, recent] = await Promise.all([
      this.prisma.invoice.count(),
      this.prisma.invoice.count({ where: { status: InvoiceStatus.UNPAID } }),
      this.prisma.invoice.count({ where: { status: InvoiceStatus.OVERDUE } }),
      this.prisma.invoice.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          invoiceNumber: true,
          total: true,
          status: true,
          createdAt: true,
          customerId: true,
          providerId: true,
        },
      }),
    ]);

    return {
      invoiceStats: { total, unpaid, overdue },
      recentInvoices: recent.map((invoice) => ({
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        total: Number(invoice.total),
        status: invoice.status,
        createdAt: invoice.createdAt,
        customerId: invoice.customerId,
        providerId: invoice.providerId,
      })),
    };
  }

  async adminGetRecurringInvoiceRuns(query: { page?: number; limit?: number } = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const [total, data] = await Promise.all([
      this.prisma.recurringInvoiceRun.count(),
      this.prisma.recurringInvoiceRun.findMany({
        orderBy: { startedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      enabled: process.env.RECURRING_INVOICE_CRON_ENABLED !== 'false',
      cronExpression: '0 * * * * *',
      timeZone: 'Asia/Ho_Chi_Minh',
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }
}
