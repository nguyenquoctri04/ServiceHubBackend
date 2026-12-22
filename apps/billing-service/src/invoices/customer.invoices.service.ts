import { ConfigService } from "@nestjs/config";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ClientProxy, RpcException } from "@nestjs/microservices";
import { BillingEventPatterns, OutboxService, SecureRpcService } from "@app/common";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { PrismaService } from "../prisma/prisma.service";
import { CustomerInvoicesQueryDto } from "@app/common/dto/customer/billing";
import { PayOSService } from "../payos/payos.service";
import { CustomerPaymentsService } from "../payments/customer.payments.service";
import { Prisma } from "@prisma/client-billing";
import { randomInt } from "crypto";
import { BillingProjectionProducerService } from "../projections/billing-projection-producer.service";
import {
    finalizeVndInvoiceLines,
    isVndRoundingAdjustmentLine,
    roundVndAmount,
} from "./vnd-rounding.util";

@Injectable()
export class CustomerInvoicesService {
    private readonly logger = new Logger(CustomerInvoicesService.name);

    constructor(
        private readonly prisma: PrismaService,
        @Inject("CONTRACT_SERVICE")
        private readonly contractClient: ClientProxy,
        @Inject("IDENTITY_SERVICE")
        private readonly identityClient: ClientProxy,
        @Inject("CATALOG_SERVICE")
        private readonly catalogClient: ClientProxy,
        private readonly secureRpc: SecureRpcService,
        private readonly payOS: PayOSService,
        private readonly customerPayments: CustomerPaymentsService,
        private readonly configService: ConfigService,
        @Optional() private readonly syncProducer?: BillingProjectionProducerService,
        @Optional() private readonly outboxService?: OutboxService,
    ) {}

    private runInTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
        return this.syncProducer ? this.syncProducer.runInTx(fn) : fn(this.prisma);
    }

    async fetchInvoices(
        query: CustomerInvoicesQueryDto,
        customerId: string | null,
    ) {
        if (!customerId) {
            return [];
        }

        const statuses = ["UNPAID", "PAID", "OVERDUE"] as const;
        const status = statuses.find((value) => value === query?.status);
        const search =
            typeof query?.search === "string" ? query.search.trim() : "";

        const invoices = await this.prisma.invoice.findMany({
            where: {
                customerId,
                ...(status ? { status } : {}),
                ...(search
                    ? {
                          invoiceNumber: {
                              contains: search,
                              mode: "insensitive",
                          },
                      }
                    : {}),
            },
            orderBy: { createdAt: "desc" },
            include: {
                items: { orderBy: { createdAt: "asc" } },
                payments: { orderBy: { createdAt: "desc" } },
                ledgerEntries: {
                    where: { type: "REFUND" },
                    orderBy: { createdAt: "desc" },
                    select: {
                        id: true,
                        amount: true,
                        currency: true,
                        status: true,
                        referenceId: true,
                        errorMessage: true,
                        violationCaseId: true,
                        externalTransactionId: true,
                        recipientBin: true,
                        recipientAccountNumber: true,
                        createdAt: true,
                        updatedAt: true,
                        completedAt: true,
                        payoutBatch: {
                            select: { batchId: true, status: true },
                        },
                        settlementAdjustment: {
                            select: {
                                reason: true,
                                ratePercent: true,
                                basisAmount: true,
                            },
                        },
                    },
                },
            },
        });

        const contractIds = new Set(
            invoices
                .map((invoice) => invoice.contractId)
                .filter((id): id is string => Boolean(id)),
        );

        const billingPeriodsById = new Map<
            string,
            { id: string; periodStart: string; periodEnd: string }
        >();

        let contractDetails: any[] = [];
        if (contractIds.size > 0) {
            try {
                const contractsResult = await this.secureRpc.send<any>(
                    this.contractClient,
                    { cmd: CustomerPatterns.GET_USED_SERVICES },
                    { customerId, page: 1, pageSize: 1000 },
                );
                contractDetails = (contractsResult?.data ?? []).filter(
                    (contract: any) => contractIds.has(contract.id),
                );
            } catch {
                // The invoice list can still be returned if contract enrichment is unavailable.
            }
        }
        const contractsById = new Map(
            contractDetails.map((detail) => [detail.id, detail]),
        );
        for (const detail of contractDetails) {
            for (const period of detail?.billingPeriods ?? []) {
                billingPeriodsById.set(period.id, period);
            }
        }

        return invoices.map(({ items, payments, ledgerEntries, ...invoice }) => ({
            ...invoice,
            isPrepayment: invoice.purpose === "CONTRACT_PREPAYMENT",
            paymentDeadlineAt: (() => {
                const signedAt = contractsById.get(invoice.contractId)?.contract
                    ?.signedAt;
                return signedAt &&
                    ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"].includes(invoice.purpose)
                    ? new Date(
                          new Date(signedAt).getTime() + 2 * 60 * 60 * 1000,
                      ).toISOString()
                    : null;
            })(),
            contractStartDate:
                contractsById.get(invoice.contractId)?.contract?.startDate ?? null,
            total: Number(invoice.total),
            billingPeriod: invoice.billingPeriodId
                ? billingPeriodsById.get(invoice.billingPeriodId)
                : undefined,
            items: items.map((item) => ({
                ...item,
                quantity: Number(item.quantity),
                unitPrice: Number(item.unitPrice),
                amount: Number(item.amount),
            })),
            payment: payments[0]
                ? {
                      ...payments[0],
                      paymentMethod: payments[0].paymentMethod,
                      paidAt: payments[0].paidAt?.toISOString(),
                      createdAt: payments[0].createdAt.toISOString(),
                  }
                : undefined,
            refunds: ledgerEntries.map((refund) => ({
                id: refund.id,
                amount: Number(refund.amount),
                currency: refund.currency,
                status: refund.status,
                referenceId: refund.referenceId,
                errorMessage: refund.errorMessage,
                violationCaseId: refund.violationCaseId,
                externalTransactionId: refund.externalTransactionId,
                recipientBin: refund.recipientBin,
                recipientAccountLast4: refund.recipientAccountNumber?.slice(-4) ?? null,
                payoutBatchId: refund.payoutBatch?.batchId ?? null,
                payoutBatchStatus: refund.payoutBatch?.status ?? null,
                reason: refund.settlementAdjustment?.reason ?? refund.errorMessage,
                ratePercent: refund.settlementAdjustment?.ratePercent == null
                    ? null
                    : Number(refund.settlementAdjustment.ratePercent),
                basisAmount: refund.settlementAdjustment?.basisAmount == null
                    ? null
                    : Number(refund.settlementAdjustment.basisAmount),
                createdAt: refund.createdAt.toISOString(),
                updatedAt: refund.updatedAt.toISOString(),
                completedAt: refund.completedAt?.toISOString() ?? null,
            })),
        }));
    }

    async checkContractRequiredPayments(contractId: string, deadlineAt?: string) {
        const invoices = await this.prisma.invoice.findMany({
            where: {
                contractId,
                purpose: { in: ["CONTRACT_PREPAYMENT", "CONTRACT_DEPOSIT"] },
                status: { not: "CANCELLED" },
            },
            select: {
                status: true,
                requiredPaymentCount: true,
                payments: {
                    where: { status: "SUCCESS" },
                    select: { paidAt: true },
                },
            },
        });
        const expectedCount = invoices.reduce(
            (max, invoice) => Math.max(max, invoice.requiredPaymentCount),
            1,
        );
        const paidInvoices = invoices.filter((invoice) => invoice.status === "PAID");
        const complete = invoices.length >= expectedCount && paidInvoices.length >= expectedCount;
        const deadline = deadlineAt ? new Date(deadlineAt) : null;
        const completeBeforeDeadline = deadline && Number.isFinite(deadline.getTime())
            ? complete && paidInvoices.filter((invoice) =>
                invoice.payments.some((payment) =>
                    payment.paidAt !== null && payment.paidAt <= deadline,
                ),
            ).length >= expectedCount
            : false;
        return {
            complete,
            completeBeforeDeadline,
            invoiceCount: invoices.length,
            expectedCount,
        };
    }

    async createPrepaymentInvoice(input: {
        contractId: string;
        customerId: string;
        providerId: string;
        billingPeriodId?: string | null;
        items: Array<{
            servicePriceId: string;
            quantity: number;
            unit: string;
            unitPrice: number;
        }>;
        requiredPaymentCount: number;
    }, externalTx?: Prisma.TransactionClient) {
        const rawItems = input.items.map((item) => {
            const quantity = Number(item.quantity);
            const unitPrice = Number(item.unitPrice);
            const itemAmount = roundVndAmount(quantity * unitPrice);
            if (
                !item.servicePriceId ||
                !item.unit ||
                !Number.isFinite(quantity) ||
                quantity <= 0 ||
                !Number.isFinite(unitPrice) ||
                !Number.isFinite(itemAmount) ||
                itemAmount <= 0
            ) {
                throw new RpcException({ statusCode: 400, message: "Thông tin dòng hóa đơn trả trước không hợp lệ." });
            }
            return {
                servicePriceId: item.servicePriceId,
                quantity,
                unit: item.unit,
                unitPrice: roundVndAmount(unitPrice),
                amount: itemAmount,
            };
        });
        const { lines: finalizedLines, total: amount } = rawItems.length
            ? finalizeVndInvoiceLines(rawItems)
            : { lines: [], total: 0 };
        if (!finalizedLines.length || !Number.isSafeInteger(amount) || amount <= 0) {
            throw new RpcException({ statusCode: 400, message: "Hóa đơn trả trước phải có ít nhất một dịch vụ có giá trị hợp lệ." });
        }
        const existing = await (externalTx ?? this.prisma).invoice.findFirst({
            where: {
                contractId: input.contractId,
                purpose: "CONTRACT_PREPAYMENT",
                status: { not: "CANCELLED" },
            },
            select: {
                id: true,
                invoiceNumber: true,
                status: true,
                purpose: true,
                total: true,
                revision: true,
                billingPeriodId: true,
            },
        });
        if (existing) {
            if (input.billingPeriodId && !existing.billingPeriodId) {
                await (externalTx ?? this.prisma).invoice.update({
                    where: { id: existing.id },
                    data: { billingPeriodId: input.billingPeriodId },
                });
            }
            return {
                id: existing.id,
                invoiceNumber: existing.invoiceNumber,
                status: existing.status,
                purpose: existing.purpose,
                total: Number(existing.total),
                revision: existing.revision,
            };
        }

        const now = new Date();
        const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;

        for (let attempt = 0; attempt < 5; attempt += 1) {
            const invoiceNumber = `HDTT-${month}-${String(randomInt(1, 100000)).padStart(5, "0")}`;
            try {
                const runCreate = async (tx: Prisma.TransactionClient) => {
                    const created = await tx.invoice.create({
                        data: {
                            invoiceNumber,
                            customerId: input.customerId,
                            contractId: input.contractId,
                            billingPeriodId: input.billingPeriodId ?? null,
                            providerId: input.providerId,
                            total: amount,
                            status: "UNPAID",
                            purpose: "CONTRACT_PREPAYMENT",
                            requiredPaymentCount: input.requiredPaymentCount,
                            createdAt: now,
                            updatedAt: now,
                            items: { create: finalizedLines.map((item) => ({ ...item, createdAt: now })) },
                        },
                        select: {
                            id: true,
                            invoiceNumber: true,
                            status: true,
                            contractId: true,
                            providerId: true,
                            customerId: true,
                            purpose: true,
                            total: true,
                            revision: true,
                        },
                    });
                    await this.syncProducer?.enqueueInvoiceSummarySynced(tx, created);
                    return {
                        id: created.id,
                        invoiceNumber: created.invoiceNumber,
                        status: created.status,
                        purpose: created.purpose,
                        total: Number(created.total),
                        revision: created.revision,
                    };
                };
                return externalTx ? await runCreate(externalTx) : await this.runInTx(runCreate);
            } catch (error) {
                const duplicate = await this.prisma.invoice.findFirst({
                    where: {
                        contractId: input.contractId,
                        purpose: "CONTRACT_PREPAYMENT",
                        status: { not: "CANCELLED" },
                    },
                    select: {
                        id: true,
                        invoiceNumber: true,
                        status: true,
                        purpose: true,
                        total: true,
                        revision: true,
                        billingPeriodId: true,
                    },
                });
                if (duplicate) {
                    if (input.billingPeriodId && !duplicate.billingPeriodId) {
                        await this.prisma.invoice.update({
                            where: { id: duplicate.id },
                            data: { billingPeriodId: input.billingPeriodId },
                        });
                    }
                    return {
                        id: duplicate.id,
                        invoiceNumber: duplicate.invoiceNumber,
                        status: duplicate.status,
                        purpose: duplicate.purpose,
                        total: Number(duplicate.total),
                        revision: duplicate.revision,
                    };
                }

                if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && attempt < 4) {
                    continue;
                }
                throw error;
            }
        }

        throw new RpcException({ statusCode: 503, message: "Không thể tạo mã hóa đơn trả trước duy nhất. Vui lòng thử lại." });
    }

    async createContractDepositInvoice(input: {
        contractId: string;
        customerId: string;
        providerId: string;
        depositAmount: number;
        requiredPaymentCount: number;
    }, externalTx?: Prisma.TransactionClient) {
        const amount = Math.round(Number(input.depositAmount));
        if (!Number.isSafeInteger(amount) || amount <= 0) {
            throw new RpcException({ statusCode: 400, message: "Số tiền đặt cọc không hợp lệ." });
        }

        const existing = await (externalTx ?? this.prisma).invoice.findFirst({
            where: {
                contractId: input.contractId,
                purpose: "CONTRACT_DEPOSIT",
                status: { not: "CANCELLED" },
            },
            select: {
                id: true,
                invoiceNumber: true,
                status: true,
                purpose: true,
                total: true,
                revision: true,
            },
        });
        if (existing) {
            return {
                id: existing.id,
                invoiceNumber: existing.invoiceNumber,
                status: existing.status,
                purpose: existing.purpose,
                total: Number(existing.total),
                revision: existing.revision,
            };
        }

        const now = new Date();
        const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const invoiceNumber = `HDCOC-${month}-${String(randomInt(1, 100000)).padStart(5, "0")}`;
            try {
                const runCreate = async (tx: Prisma.TransactionClient) => {
                    const created = await tx.invoice.create({
                        data: {
                            invoiceNumber,
                            customerId: input.customerId,
                            contractId: input.contractId,
                            providerId: input.providerId,
                            total: amount,
                            status: "UNPAID",
                            purpose: "CONTRACT_DEPOSIT",
                            requiredPaymentCount: input.requiredPaymentCount,
                            createdAt: now,
                            updatedAt: now,
                            items: {
                                create: {
                                    quantity: 1,
                                    unit: "khoản đặt cọc",
                                    unitPrice: amount,
                                    amount,
                                    createdAt: now,
                                },
                            },
                        },
                        select: {
                            id: true,
                            invoiceNumber: true,
                            status: true,
                            contractId: true,
                            providerId: true,
                            customerId: true,
                            purpose: true,
                            total: true,
                            revision: true,
                        },
                    });
                    await this.syncProducer?.enqueueInvoiceSummarySynced(tx, created);
                    return {
                        id: created.id,
                        invoiceNumber: created.invoiceNumber,
                        status: created.status,
                        purpose: created.purpose,
                        total: Number(created.total),
                        revision: created.revision,
                    };
                };
                return externalTx ? await runCreate(externalTx) : await this.runInTx(runCreate);
            } catch (error) {
                const duplicate = await this.prisma.invoice.findFirst({
                    where: {
                        contractId: input.contractId,
                        purpose: "CONTRACT_DEPOSIT",
                        status: { not: "CANCELLED" },
                    },
                    select: {
                        id: true,
                        invoiceNumber: true,
                        status: true,
                        purpose: true,
                        total: true,
                        revision: true,
                    },
                });
                if (duplicate) {
                    return {
                        id: duplicate.id,
                        invoiceNumber: duplicate.invoiceNumber,
                        status: duplicate.status,
                        purpose: duplicate.purpose,
                        total: Number(duplicate.total),
                        revision: duplicate.revision,
                    };
                }

                if (
                    error instanceof Prisma.PrismaClientKnownRequestError &&
                    error.code === "P2002" &&
                    attempt < 4
                ) {
                    continue;
                }
                throw error;
            }
        }
        throw new RpcException({ statusCode: 503, message: "Không thể tạo mã hóa đơn cọc duy nhất, vui lòng thử lại." });
    }

    async deleteContractPrepaymentInvoice(contractId: string) {
        const expired = await this.prisma.invoice.findMany({
            where: {
                contractId,
                status: { in: ["UNPAID", "OVERDUE"] },
            },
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
        if (expired.length === 0) return { count: 0 };

        const ids = expired.map(({ id }) => id);
        const now = new Date();
        // Wave 5 (§4.1): Soft-void instead of hard-delete to preserve paymentLinkId for SETTLED_AFTER_CANCEL
        await this.prisma.$transaction(async (tx) => {
            await tx.payment.updateMany({
                where: { invoiceId: { in: ids }, status: "PENDING" },
                data: { status: "CANCELLED", cancelRequestedAt: now },
            });
            await tx.invoice.updateMany({
                where: { id: { in: ids }, status: { in: ["UNPAID", "OVERDUE"] } },
                data: {
                    status: "CANCELLED",
                    voidedAt: now,
                    voidReason: "CONTRACT_PREPAYMENT_EXPIRED_OR_VOIDED",
                    revision: { increment: 1 },
                    updatedAt: now,
                },
            });
            for (const inv of expired) {
                if (this.outboxService && tx.outboxMessage) {
                    await this.outboxService.publishLocal(tx, {
                        eventType: BillingEventPatterns.INVOICE_CANCELLED,
                        aggregateType: "Invoice",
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
                            status: "CANCELLED",
                            total: Number(inv.total),
                            voidedAt: now.toISOString(),
                            voidReason: "CONTRACT_PREPAYMENT_EXPIRED_OR_VOIDED",
                        },
                    });
                } else {
                    await this.syncProducer?.enqueueInvoiceSummarySynced(tx, {
                        ...inv,
                        status: "CANCELLED",
                        revision: (inv.revision || 1) + 1,
                    });
                }
            }
        });
        return { count: ids.length };
    }

    async cancelContractPrepaymentInvoice(contractId: string) {
        const invoices = await this.prisma.invoice.findMany({
            where: {
                contractId,
                status: { in: ["UNPAID", "OVERDUE", "PAID"] },
            },
            select: {
                id: true,
                invoiceNumber: true,
                status: true,
                contractId: true,
                providerId: true,
                customerId: true,
                purpose: true,
                total: true,
                revision: true,
            },
        });

        if (invoices.some((invoice) => invoice.status === "PAID")) {
            throw new RpcException({
                statusCode: 409,
                message:
                    "Hóa đơn của dịch vụ đã được thanh toán nên không thể hủy dịch vụ.",
            });
        }

        const ids = invoices.map(({ id }) => id);
        if (ids.length === 0) return { count: 0 };

        const now = new Date();
        // Wave 5 (§4.1): Soft-void instead of hard-delete to preserve Payment references
        await this.prisma.$transaction(async (tx) => {
            await tx.payment.updateMany({
                where: { invoiceId: { in: ids }, status: "PENDING" },
                data: { status: "CANCELLED", cancelRequestedAt: now },
            });
            await tx.invoice.updateMany({
                where: { id: { in: ids }, status: { in: ["UNPAID", "OVERDUE"] } },
                data: {
                    status: "CANCELLED",
                    voidedAt: now,
                    voidReason: "CONTRACT_SERVICE_CANCELLED",
                    revision: { increment: 1 },
                    updatedAt: now,
                },
            });
            for (const inv of invoices) {
                if (this.outboxService && tx.outboxMessage) {
                    await this.outboxService.publishLocal(tx, {
                        eventType: BillingEventPatterns.INVOICE_CANCELLED,
                        aggregateType: "Invoice",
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
                            status: "CANCELLED",
                            total: Number(inv.total),
                            voidedAt: now.toISOString(),
                            voidReason: "CONTRACT_SERVICE_CANCELLED",
                        },
                    });
                } else {
                    await this.syncProducer?.enqueueInvoiceSummarySynced(tx, {
                        ...inv,
                        status: "CANCELLED",
                        revision: (inv.revision || 1) + 1,
                    });
                }
            }
        });
        return { count: ids.length };
    }

    async createQrCode(params: { invoiceId: string; customerId: string }) {
        let createdPaymentLinkId: string | undefined;
        let confirmedPaidLink: {
            invoiceId: string;
            paymentLinkId: string;
            paidAt: Date;
            amountPaid: number;
        } | undefined;
        const paymentLink = await this.prisma.$transaction(
            async (tx) => {
                // Serialize link creation per invoice across all service instances.
                await tx.$queryRaw`
                    SELECT pg_advisory_xact_lock(
                        hashtextextended(${params.invoiceId}, 0)
                    ) IS NULL AS "lockResult"
                `;

                return this.createQrCodeWithLock(
                    params,
                    tx,
                    (paymentLinkId) => {
                        createdPaymentLinkId = paymentLinkId;
                    },
                    (payment) => {
                        confirmedPaidLink = payment;
                    },
                );
            },
            { maxWait: 10_000, timeout: 30_000 },
        );

        if (confirmedPaidLink) {
            await this.customerPayments.markInvoicePaid(
                confirmedPaidLink.invoiceId,
                confirmedPaidLink.paymentLinkId,
                confirmedPaidLink.paidAt,
                confirmedPaidLink.amountPaid,
            );
            await this.customerPayments.removeReconciliation(
                confirmedPaidLink.paymentLinkId,
            );
        }

        // Redis scheduling is best effort and happens after the DB commit, so a
        // Redis outage cannot roll back the durable payment-link record.
        if (createdPaymentLinkId) {
            try {
                await this.customerPayments.scheduleReconciliation(
                    params.invoiceId,
                    createdPaymentLinkId,
                );
            } catch (error) {
                this.logger.warn(
                    `Could not schedule reconciliation for payment link ${createdPaymentLinkId}: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
        return paymentLink;
    }

    private async createQrCodeWithLock(
        params: { invoiceId: string; customerId: string },
        tx: Prisma.TransactionClient,
        onPaymentLinkCreated: (paymentLinkId: string) => void,
        onPaymentLinkPaid: (payment: {
            invoiceId: string;
            paymentLinkId: string;
            paidAt: Date;
            amountPaid: number;
        }) => void,
    ) {
        const { invoiceId, customerId } = params;
        const invoice = await tx.invoice.findFirst({
            where: {
                AND: [
                    { id: invoiceId },
                    { customerId: customerId },
                    {
                        status: {
                            in: ["UNPAID", "OVERDUE"],
                        },
                    },
                ],
            },
            include: {
                items: { orderBy: { createdAt: "asc" } },
                payments: { orderBy: { createdAt: "desc" }, take: 1 },
            },
        });

        if (!invoice) {
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy hóa đơn có thể thanh toán.",
            });
        }

        const existingPayment = invoice.payments[0];
        if (existingPayment) {
            const existingLink = await this.payOS.getPaymentLinkStatus(
                existingPayment.paymentLinkId,
            );
            let savedLinkData = {
                checkoutUrl: existingPayment.checkOutUrl,
                qrCode: existingPayment.qrCode,
            };
            if (!savedLinkData.checkoutUrl || !savedLinkData.qrCode) {
                const cachedLinkData =
                    await this.customerPayments.getPaymentLinkData(
                        existingPayment.paymentLinkId,
                    );
                if (cachedLinkData) {
                    savedLinkData = cachedLinkData;
                    await tx.payment.update({
                        where: { id: existingPayment.id },
                        data: {
                            checkOutUrl: cachedLinkData.checkoutUrl,
                            qrCode: cachedLinkData.qrCode,
                        },
                    });
                }
            }

            // ========== Test xong bỏ comment chỗ này ==========
            if (
                existingLink.status === "PAID"
                && existingLink.amountPaid >= Number(invoice.total)
            ) {
                onPaymentLinkPaid({
                    invoiceId: invoice.id,
                    paymentLinkId: existingPayment.paymentLinkId,
                    paidAt: existingLink.paidAt
                        ? new Date(existingLink.paidAt)
                        : new Date(),
                    amountPaid: existingLink.amountPaid,
                });
                return {
                    ...existingLink,
                    ...savedLinkData,
                };
            }

            if (
                ["PENDING", "PROCESSING", "UNDERPAID"].includes(
                    existingLink.status,
                )
            ) {
                await tx.payment.update({
                    where: { id: existingPayment.id },
                    data: { status: "PENDING", paidAt: null },
                });
                if (!savedLinkData.checkoutUrl || !savedLinkData.qrCode) {
                    throw new RpcException({
                        statusCode: 409,
                        message:
                            "Không lấy được thông tin QR đã lưu. Liên kết cũ vẫn được giữ nguyên.",
                    });
                }
                return {
                    ...existingLink,
                    ...savedLinkData,
                };
            }

            throw new RpcException({
                statusCode: 409,
                message: "Payment link is no longer available. Contact support.",
            });
        }

        // ========== Test xong bỏ comment chỗ này ==========
        const amount = Number(invoice.total);
        if (!Number.isSafeInteger(amount) || amount <= 0) {
            throw new RpcException({
                statusCode: 400,
                message: "Số tiền hóa đơn phải là số nguyên dương hợp lệ để thanh toán.",
            });
        }

        // const amount = 2000;

        const returnUrl = this.configService.get<string>("PAYOS_RETURN_URL");
        const cancelUrl = this.configService.get<string>("PAYOS_CANCEL_URL");
        if (!returnUrl || !cancelUrl) {
            throw new RpcException({
                statusCode: 500,
                message: "Chưa cấu hình PAYOS_RETURN_URL và PAYOS_CANCEL_URL.",
            });
        }

        const servicePriceIds = [
            ...new Set(
                invoice.items
                    .map((item) => item.servicePriceId)
                    .filter((id): id is string => Boolean(id)),
            ),
        ];

        const [customerInformation, priceDetails] = await Promise.all([
            this.secureRpc.send<any>(
                this.identityClient,
                { cmd: CustomerPatterns.GET_CUSTOMER_INFORMATION },
                { customerId },
            ),
            servicePriceIds.length > 0
                ? this.secureRpc.send<any[]>(
                      this.catalogClient,
                      { cmd: CustomerPatterns.GET_SERVICE_PRICE_DETAILS },
                      { servicePriceIds },
                  )
                : Promise.resolve([]),
        ]);

        const serviceNameByPriceId = new Map<string, string>();
        for (const detail of priceDetails) {
            if (
                typeof detail.servicePriceId === "string" &&
                typeof detail.service?.name === "string"
            ) {
                serviceNameByPriceId.set(
                    detail.servicePriceId,
                    detail.service.name,
                );
            }
        }

        const amountItems = invoice.items.map((item, index) => {
            const itemAmount = Number(item.amount);
            const isAdjustment = isVndRoundingAdjustmentLine(item);
            if (!Number.isFinite(itemAmount) || (!isAdjustment && itemAmount < 0)) {
                throw new RpcException({
                    statusCode: 400,
                    message: "Chi tiết hóa đơn có số tiền không hợp lệ.",
                });
            }

            return {
                name:
                    serviceNameByPriceId.get(item.servicePriceId ?? "") ||
                    `Dịch vụ ${index + 1}`,
                quantity: 1,
                price: Math.round(itemAmount),
            };
        });

        const hasFractionalOrAdjustment = invoice.items.some((item) => {
            const itemAmount = Number(item.amount);
            return (
                isVndRoundingAdjustmentLine(item) ||
                !Number.isInteger(itemAmount) ||
                itemAmount <= 0
            );
        });

        const payOsItems =
            !hasFractionalOrAdjustment &&
            amountItems.length > 0 &&
            amountItems.reduce((sum, item) => sum + item.price, 0) === amount
                ? amountItems
                : [
                      {
                          name: `Hóa đơn ${invoice.invoiceNumber}`,
                          quantity: 1,
                          price: amount,
                      },
                  ];

        const buyerName =
            customerInformation?.personalInfo?.fullName?.trim() ||
            customerInformation?.contactInfo?.email ||
            "Khách hàng";
        const buyerEmail = customerInformation?.contactInfo?.email || "";
        const buyerAddress =
            customerInformation?.personalInfo?.permanentAddress?.trim() ||
            "Chưa cung cấp";

        const paymentLink = await this.payOS.createPaymentLink({
            amount,
            // Nội dung PayOS tối đa 24 ký tự; mã ngắn này được suy ra từ UUID hóa đơn.
            // Luồng đối soát vẫn dựa trên paymentLinkId/orderCode, không dựa trên description.
            description: `HD${invoice.id.replace(/-/g, "").slice(-22)}`,
            returnUrl,
            cancelUrl,
            buyerName,
            buyerEmail,
            buyerAddress,
            items: payOsItems,
            taxPercentage: -2,
        });
        onPaymentLinkCreated(paymentLink.paymentLinkId);
        const paymentData = {
            paymentMethod: "TRANSFER" as const,
            paymentLinkId: paymentLink.paymentLinkId,
            qrCode: paymentLink.qrCode,
            checkOutUrl: paymentLink.checkoutUrl,
            status: "PENDING" as const,
            paidAt: null,
        };

        await tx.payment.create({
            data: {
                invoiceId: invoice.id,
                ...paymentData,
                createdAt: new Date(),
            },
        });

        return paymentLink;
    }

    async checkPaymentStatus(params: {
        invoiceId: string;
        customerId: string;
    }) {
        const invoice = await this.prisma.invoice.findFirst({
            where: {
                id: params.invoiceId,
                customerId: params.customerId,
            },
            include: {
                payments: {
                    orderBy: { createdAt: "desc" },
                    take: 1,
                },
            },
        });

        if (!invoice) {
            throw new RpcException({
                statusCode: 404,
                message: "Không tìm thấy hóa đơn.",
            });
        }

        const payment = invoice.payments[0];
        if (
            !payment ||
            !payment.paymentLinkId ||
            payment.status !== "PENDING" ||
            invoice.status === "PAID" ||
            !["UNPAID", "OVERDUE"].includes(invoice.status)
        ) {
            return {
                checked: false,
                invoiceStatus: invoice.status,
                paymentStatus: payment?.status ?? null,
            };
        }

        return this.customerPayments.checkPaymentStatus(
            invoice.id,
            payment.paymentLinkId,
        );
    }

    async hasOutstandingInvoicesForCustomer(params: {
        customerId: string;
    }) {
        const count = await this.prisma.invoice.count({
            where: {
                customerId: params.customerId,
                status: { in: ["UNPAID", "OVERDUE"] },
            },
        });
        return { hasOutstandingInvoices: count > 0, outstandingInvoiceCount: count };
    }
}
