import { PrismaClient, InvoiceStatus, PaymentMethod, PaymentStatus, ReadingSource, ReadingStatus, MeterStatus, LedgerType, LedgerStatus, PayoutBatchStatus } from "@prisma/client-billing";
import { PrismaClient as ContractClient } from "@prisma/client-contract";
import { PrismaClient as CatalogClient } from "@prisma/client-catalog";
import { PrismaClient as IdentityClient } from "@prisma/client-identity";
import * as crypto from "crypto";
import * as dotenv from "dotenv";
import * as path from "path";
import Redis from "ioredis";
import { parseRedisUrl } from "../../../libs/common/src/utils/redis.config";

dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

const prisma = new PrismaClient();
const contractPrisma = new ContractClient();
const catalogPrisma = new CatalogClient();
const identityPrisma = new IdentityClient();
const now = new Date();

// Cross-service UUID generators (Đồng bộ chuẩn 100% với identity, catalog, contract, notification, audit)
const userId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const providerId = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const serviceId = (n: number) => `61000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const servicePriceId = (n: number) => `62000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const roomId = (n: number) => `6b000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contractId = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const periodId = (n: number) => `71000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const meterId = (n: number) => `80000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const readingId = (n: number) => `81000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const usageId = (n: number) => `82000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const invoiceId = (n: number) => `83000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const invoiceItemId = (n: number) => `84000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const paymentId = (n: number) => `85000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ledgerId = (n: number) => `86000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const payoutBatchId = (n: number) => `87000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Giá thuê phòng cơ sở theo 10 Bất động sản
const propertyBaseRents = [
    16000000, // 1: Vinhomes
    1200000,  // 2: KTX Cỏ May
    12500000, // 3: CityHouse
    18500000, // 4: Masteri Thảo Điền
    14000000, // 5: Eco Green
    6500000,  // 6: EHome Nam Long
    13500000, // 7: Sunrise City
    600000,   // 8: KTX ĐHQG
    3200000,  // 9: Nhà trọ Hoàng Phát
    6200000,  // 10: Hàng Xanh Residence
];

async function clearPayoutRedisState(): Promise<number> {
    const redis = new Redis({
        ...parseRedisUrl(process.env.REDIS_CACHE_URL),
        maxRetriesPerRequest: 2,
        retryStrategy: () => null,
    });
    let deletedCount = 0;

    try {
        const explicitKeys = [
            "payouts:retry:queue",
            "payouts:retry:processing",
            "payouts:retry:worker:lock",
            "billing:customer-refunds:daily-lock",
        ];
        deletedCount += await redis.del(...explicitKeys);

        let cursor = "0";
        do {
            const [nextCursor, keys] = await redis.scan(cursor, "MATCH", "payouts:*", "COUNT", 200);
            cursor = nextCursor;
            if (keys.length > 0) {
                deletedCount += await redis.del(...keys);
            }
        } while (cursor !== "0");

        return deletedCount;
    } finally {
        await redis.quit().catch(() => redis.disconnect());
    }
}

async function main() {
    console.log("--> Đang seed Billing Service...");

    // Tải dữ liệu tham chiếu chuẩn từ Identity, Catalog và Contract để bảo đảm toàn vẹn 100%
    const [allContracts, allPrices, allProviders] = await Promise.all([
        contractPrisma.contract.findMany({
            include: { services: true, billingPeriods: true },
        }),
        catalogPrisma.servicePrice.findMany({
            include: { service: true },
        }),
        identityPrisma.provider.findMany({
            select: { id: true, identityId: true },
        }),
    ]);

    const contractMap = new Map(allContracts.map((c) => [c.id, c]));
    const priceMap = new Map(allPrices.map((p) => [p.id, p]));
    const providerIdentityMap = new Map(allProviders.map((p) => [p.id, p.identityId]));

    const findMatchingPeriodId = (c: (typeof allContracts)[number] | undefined, targetDate: Date): string | null => {
        if (!c?.billingPeriods?.length) return null;
        const y = targetDate.getFullYear();
        const m = targetDate.getMonth();
        const exact = c.billingPeriods.find((bp) => {
            const ps = new Date(bp.periodStart);
            return ps.getFullYear() === y && ps.getMonth() === m;
        });
        if (exact) return exact.id;
        const rangeMatch = c.billingPeriods.find((bp) => {
            const ps = new Date(bp.periodStart).getTime();
            const pe = new Date(bp.periodEnd).getTime();
            const t = targetDate.getTime();
            return t >= ps && t <= pe;
        });
        return rangeMatch?.id ?? null;
    };

    // 1. CLEAR DỮ LIỆU CŨ THEO ĐÚNG THỨ TỰ PHỤ THUỘC (Ledger tham chiếu Invoice, PayoutBatch & Settlement)
    await prisma.ledger.deleteMany();
    await prisma.settlementAdjustmentAllocation.deleteMany();
    await prisma.settlementAdjustment.deleteMany();
    await prisma.settlementTranche.deleteMany();
    await prisma.settlementPlan.deleteMany();
    await prisma.payoutBatch.deleteMany();
    await prisma.idempotencyRecord.deleteMany();
    await prisma.outboxMessage.deleteMany();
    await prisma.inboxMessage.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.invoiceItem.deleteMany();
    await prisma.invoice.deleteMany();
    await prisma.serviceUsage.deleteMany();
    await prisma.meterReading.deleteMany();
    await prisma.meter.deleteMany();

    const clearedRedisKeys = await clearPayoutRedisState();

    // 2. TẠO 60 ĐỒNG HỒ ĐIỆN VÀ NƯỚC (CHO 10 BẤT ĐỘNG SẢN)
    const meterInserts = [];
    let meterCounter = 1;

    for (let pNum = 1; pNum <= 10; pNum++) {
        // Mỗi BĐS tạo 1 đồng hồ điện và 1 đồng hồ nước sinh hoạt
        const elecMeterDbId = meterId((pNum - 1) * 2 + 1);
        const waterMeterDbId = meterId((pNum - 1) * 2 + 2);
        const elecServId = serviceId((pNum - 1) * 3 + 2);
        const waterServId = serviceId((pNum - 1) * 3 + 3);

        meterInserts.push({
            id: elecMeterDbId,
            providerId: providerId(pNum),
            serviceId: elecServId,
            name: `Đồng hồ điện sinh hoạt (BĐS ${pNum})`,
            unit: "kWh",
            status: "ACTIVE" as MeterStatus,
            createdAt: now,
            updatedAt: now,
        });

        meterInserts.push({
            id: waterMeterDbId,
            providerId: providerId(pNum),
            serviceId: waterServId,
            name: `Đồng hồ nước sinh hoạt (BĐS ${pNum})`,
            unit: "m³",
            status: "ACTIVE" as MeterStatus,
            createdAt: now,
            updatedAt: now,
        });
    }
    await prisma.meter.createMany({ data: meterInserts, skipDuplicates: true });

    // 3. TẠO CHỈ SỐ ĐO (READINGS), TIÊU THỤ (USAGES), HÓA ĐƠN (INVOICES) & THANH TOÁN (PAYMENTS)
    // 120 Hợp đồng Housing: mỗi hợp đồng tạo 3-4 kỳ hóa đơn
    // 40 Hợp đồng Dịch vụ ngoài: mỗi hợp đồng tạo 1-2 hóa đơn
    const readingInserts = [];
    const usageInserts = [];
    const invoiceInserts = [];
    const invoiceItemInserts = [];
    const paymentInserts = [];

    let readingCounter = 1;
    let usageCounter = 1;
    let invoiceCounter = 1;
    let invoiceItemCounter = 1;
    let paymentCounter = 1;

    // --- A. HÓA ĐƠN HOUSING (TIỀN NHÀ + ĐIỆN + NƯỚC) ---
    for (let cNum = 1; cNum <= 120; cNum++) {
        const cId = contractId(cNum);
        const contractObj = contractMap.get(cId);
        if (!contractObj) continue;

        const pNum = Math.floor((cNum - 1) / 12) + 1; // Provider 1 -> 10
        const custId = contractObj.customerId;
        const provId = contractObj.providerId;
        const rId = contractObj.roomId || roomId(((pNum - 1) * 40) + ((cNum - 1) % 12) + 1);
        const recorderId = providerIdentityMap.get(provId) || userId(200 + pNum);
        const cIdx = ((cNum - 1) % 12) + 1; // 1 to 12

        // Chỉ seed hóa đơn cho các hợp đồng đang ACTIVE hoặc PENDING_PAYMENT
        if (contractObj.status !== "ACTIVE" && contractObj.status !== "PENDING_PAYMENT") {
            continue;
        }

        const housingPriceId = servicePriceId((pNum - 1) * 3 + 1);
        const elecPriceId = servicePriceId((pNum - 1) * 3 + 2);
        const waterPriceId = servicePriceId((pNum - 1) * 3 + 3);

        const baseRent = Number(priceMap.get(housingPriceId)?.price ?? propertyBaseRents[pNum - 1]);

        // Hợp đồng PENDING_PAYMENT: Chỉ có duy nhất 1 hóa đơn tiền đặt cọc giữ chỗ ở trạng thái UNPAID
        if (contractObj.status === "PENDING_PAYMENT") {
            const depInvId = invoiceId(invoiceCounter++);
            invoiceInserts.push({
                id: depInvId,
                invoiceNumber: `HDCOC-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: custId,
                contractId: cId,
                billingPeriodId: null,
                providerId: provId,
                total: baseRent,
                status: "UNPAID",
                purpose: "CONTRACT_DEPOSIT" as const,
                createdAt: new Date(now.getTime() - 12 * 3600000),
                updatedAt: new Date(now.getTime() - 12 * 3600000),
            });
            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: depInvId,
                servicePriceId: housingPriceId,
                quantity: 1,
                unit: "tháng",
                unitPrice: baseRent,
                amount: baseRent,
                createdAt: new Date(now.getTime() - 12 * 3600000),
            });
            continue;
        }

        // Tạo 1 hóa đơn tiền đặt cọc ban đầu (PAID) khi bắt đầu hợp đồng để bảo đảm tính minh bạch giữa Hợp đồng và Hóa đơn
        const depInvId = invoiceId(invoiceCounter++);
        const contractStartDate = new Date(contractObj.startDate);
        invoiceInserts.push({
            id: depInvId,
            invoiceNumber: `HDCOC-${contractStartDate.getFullYear()}${String(contractStartDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: custId,
            contractId: cId,
            billingPeriodId: null,
            providerId: provId,
            total: baseRent,
            status: "PAID",
            purpose: "CONTRACT_DEPOSIT" as const,
            createdAt: contractStartDate,
            updatedAt: contractStartDate,
        });
        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: depInvId,
            servicePriceId: housingPriceId,
            quantity: 1,
            unit: "tháng",
            unitPrice: baseRent,
            amount: baseRent,
            createdAt: contractStartDate,
        });
        paymentInserts.push({
            id: paymentId(paymentCounter++),
            invoiceId: depInvId,
            paymentMethod: "TRANSFER",
            paymentLinkId: `PAYLINK-DEP-${cNum}`,
            status: "SUCCESS" as PaymentStatus,
            paidAt: contractStartDate,
            createdAt: contractStartDate,
            qrCode: null,
            checkOutUrl: null,
        });

        // Tạo 6 kỳ hóa đơn liên tiếp: 5 tháng trước đến tháng hiện tại để hiển thị đầy đủ biểu đồ 6 tháng
        for (let m = 0; m < 6; m++) {
            // Đối với tháng hiện tại (m = 5):
            // cIdx = 5, 6, 7, 8: Đã ghi chỉ số và lập hóa đơn
            // cIdx = 9, 10: CHƯA ghi chỉ số kỳ này (để Provider trải nghiệm ghi chỉ số thủ công / OCR / Excel)
            const isPendingThisMonth = (m === 5 && (cIdx === 9 || cIdx === 10));
            if (isPendingThisMonth) {
                continue;
            }

            const targetDate = new Date(now.getFullYear(), now.getMonth() - (5 - m), 5);
            const invoiceYear = targetDate.getFullYear();
            const invoiceMonth = targetDate.getMonth() + 1;
            const invoiceDate = targetDate;
            const assignedPeriodId = findMatchingPeriodId(contractObj, targetDate);

            // Mức tiêu thụ điện, nước sinh hoạt thực tế
            const elecUsage = 95 + ((cNum * 7 + m * 13) % 80); // 95 -> 175 kWh
            const waterUsage = 11 + ((cNum * 3 + m * 5) % 10);  // 11 -> 20 m3

            const elecCost = elecUsage * 3800;
            const waterCost = waterUsage * 22000;
            const totalInvoiceAmount = baseRent + elecCost + waterCost;

            // Đồng hồ tương ứng của BĐS
            const elecMeterDbId = meterId((pNum - 1) * 2 + 1);
            const waterMeterDbId = meterId((pNum - 1) * 2 + 2);

            // Chỉ số công tơ
            const startElecVal = 1000 + (cNum * 200) + (m * 150);
            const endElecVal = startElecVal + elecUsage;
            const startWaterVal = 150 + (cNum * 20) + (m * 15);
            const endWaterVal = startWaterVal + waterUsage;

            const startElecId = readingId(readingCounter++);
            const endElecId = readingId(readingCounter++);
            const startWaterId = readingId(readingCounter++);
            const endWaterId = readingId(readingCounter++);

            const elecMeterPhotos = [
                "https://images.unsplash.com/photo-1558494949-ef010cbdcc31?w=800",
                "https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?w=800",
                "https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800",
            ];
            const waterMeterPhotos = [
                "https://images.unsplash.com/photo-1585704032915-c3400ca199e7?w=800",
                "https://images.unsplash.com/photo-1584820927498-cfe5211fd8bf?w=800",
                "https://images.unsplash.com/photo-1548839140-29a749e1bc4e?w=800",
            ];

            readingInserts.push({
                id: startElecId,
                roomId: rId,
                contractId: cId,
                meterId: elecMeterDbId,
                recordedBy: recorderId,
                value: startElecVal,
                imgUrl: elecMeterPhotos[startElecId.charCodeAt(startElecId.length - 1) % elecMeterPhotos.length],
                source: "MANUAL" as ReadingSource,
                status: "VALID" as ReadingStatus,
                createdAt: new Date(invoiceYear, invoiceMonth - 2, 28),
                updatedAt: new Date(invoiceYear, invoiceMonth - 2, 28),
            });

            readingInserts.push({
                id: endElecId,
                roomId: rId,
                contractId: cId,
                meterId: elecMeterDbId,
                recordedBy: recorderId,
                value: endElecVal,
                imgUrl: elecMeterPhotos[endElecId.charCodeAt(endElecId.length - 1) % elecMeterPhotos.length],
                source: "IMAGE" as ReadingSource,
                status: "VALID" as ReadingStatus,
                createdAt: invoiceDate,
                updatedAt: invoiceDate,
            });

            readingInserts.push({
                id: startWaterId,
                roomId: rId,
                contractId: cId,
                meterId: waterMeterDbId,
                recordedBy: recorderId,
                value: startWaterVal,
                imgUrl: waterMeterPhotos[startWaterId.charCodeAt(startWaterId.length - 1) % waterMeterPhotos.length],
                source: "MANUAL" as ReadingSource,
                status: "VALID" as ReadingStatus,
                createdAt: new Date(invoiceYear, invoiceMonth - 2, 28),
                updatedAt: new Date(invoiceYear, invoiceMonth - 2, 28),
            });

            readingInserts.push({
                id: endWaterId,
                roomId: rId,
                contractId: cId,
                meterId: waterMeterDbId,
                recordedBy: recorderId,
                value: endWaterVal,
                imgUrl: waterMeterPhotos[endWaterId.charCodeAt(endWaterId.length - 1) % waterMeterPhotos.length],
                source: "IMAGE" as ReadingSource,
                status: "VALID" as ReadingStatus,
                createdAt: invoiceDate,
                updatedAt: invoiceDate,
            });

            // Ghi nhận ServiceUsage gắn đúng BillingPeriod của kỳ đó
            usageInserts.push({
                id: usageId(usageCounter++),
                billingPeriodId: assignedPeriodId,
                startReadingId: startElecId,
                endReadingId: endElecId,
                createdAt: invoiceDate,
            });
            usageInserts.push({
                id: usageId(usageCounter++),
                billingPeriodId: assignedPeriodId,
                startReadingId: startWaterId,
                endReadingId: endWaterId,
                createdAt: invoiceDate,
            });

            // Phân bổ trạng thái hóa đơn 6 kỳ:
            // m < 4 (các tháng trước): 100% PAID
            // m = 4 (tháng trước): 85% PAID, 15% OVERDUE (bao gồm cNum === 5 để khớp TRIG_PAYMENT_CRITICAL)
            // m = 5 (tháng hiện tại): 40% PAID, 50% UNPAID, 10% OVERDUE
            let invStatus: InvoiceStatus = "PAID";
            if (m === 4 && (cNum % 7 === 0 || cNum === 5)) {
                invStatus = "OVERDUE";
            } else if (m === 5) {
                if (cNum % 10 === 0) invStatus = "OVERDUE";
                else if (cNum % 2 === 0) invStatus = "UNPAID";
                else invStatus = "PAID";
            }

            const invId = invoiceId(invoiceCounter++);
            const invoiceNumStr = `HDDT-${invoiceYear}${String(invoiceMonth).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`;

            invoiceInserts.push({
                id: invId,
                invoiceNumber: invoiceNumStr,
                customerId: custId,
                contractId: cId,
                billingPeriodId: assignedPeriodId,
                providerId: provId,
                total: totalInvoiceAmount,
                status: invStatus,
                createdAt: invoiceDate,
                updatedAt: invStatus === "PAID" ? new Date(invoiceDate.getTime() + 86400000 * 2) : invoiceDate,
            });

            // 3 Mục chi tiết hóa đơn (InvoiceItems)
            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: housingPriceId,
                quantity: 1,
                unit: "tháng",
                unitPrice: baseRent,
                amount: baseRent,
                createdAt: invoiceDate,
            });

            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: elecPriceId,
                quantity: elecUsage,
                unit: "kWh",
                unitPrice: 3800,
                amount: elecCost,
                createdAt: invoiceDate,
            });

            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: waterPriceId,
                quantity: waterUsage,
                unit: "m³",
                unitPrice: 22000,
                amount: waterCost,
                createdAt: invoiceDate,
            });

            // Ghi nhận thanh toán (Payment) cho hóa đơn
            if (invStatus === "PAID") {
                const methods: PaymentMethod[] = ["TRANSFER", "CASH"];
                const method = methods[(cNum + m) % 2];
                const paymentDate = (m === 5)
                    ? new Date(now.getTime() - ((cNum % 6) + 1) * 3600000)
                    : new Date(invoiceDate.getTime() + 86400000 * 2);

                paymentInserts.push({
                    id: paymentId(paymentCounter++),
                    invoiceId: invId,
                    paymentMethod: method,
                    paymentLinkId: method !== "CASH" ? `PAYLINK-${invId.substring(invId.length - 8)}` : null,
                    status: "SUCCESS" as PaymentStatus,
                    paidAt: paymentDate,
                    createdAt: paymentDate,
                    qrCode: null,
                    checkOutUrl: null,
                });
            } else if (invStatus === "OVERDUE" && cNum % 2 === 0) {
                // Thử thanh toán nhưng thất bại (FAILED)
                paymentInserts.push({
                    id: paymentId(paymentCounter++),
                    invoiceId: invId,
                    paymentMethod: "TRANSFER",
                    paymentLinkId: `PAYLINK-${invId.substring(invId.length - 8)}`,
                    status: "FAILED" as PaymentStatus,
                    paidAt: null,
                    createdAt: new Date(invoiceDate.getTime() + 86400000 * 10),
                    qrCode: null,
                    checkOutUrl: null
                });
            } else if (invStatus === "UNPAID" && cNum % 3 === 0) {
                // Đang chờ xử lý (PENDING)
                paymentInserts.push({
                    id: paymentId(paymentCounter++),
                    invoiceId: invId,
                    paymentMethod: "TRANSFER",
                    paymentLinkId: `PAYLINK-${invId.substring(invId.length - 8)}`,
                    status: "PENDING" as PaymentStatus,
                    paidAt: null,
                    createdAt: now,
                    qrCode: null,
                    checkOutUrl: null
                });
            }
        }
    }

    // --- B. HÓA ĐƠN DỊCH VỤ NGOÀI (EXTERNAL SERVICES) CHO 6 THÁNG ---
    for (let extC = 121; extC <= 168; extC++) {
        const cId = contractId(extC);
        const contractObj = contractMap.get(cId);
        if (!contractObj || contractObj.providerId === providerId(26)) {
            continue; // Provider 26 (support@vinhomes.vn) được xử lý cấu hình đa dạng ở Khối C riêng biệt
        }

        const custId = contractObj.customerId;
        const provId = contractObj.providerId;
        const extPriceId = contractObj.services?.[0]?.servicePriceId || servicePriceId(31);
        const priceObj = priceMap.get(extPriceId);
        const serviceAmount = Number(priceObj?.price ?? 250000);
        const unitLabel = priceObj?.unit || "gói";

        // Hợp đồng DRAFT, PENDING_SIGNATURE, CANCELLED: Tuyệt đối KHÔNG có hóa đơn quá khứ
        if (contractObj.status === "DRAFT" || contractObj.status === "PENDING_SIGNATURE" || contractObj.status === "CANCELLED") {
            continue;
        }

        // Hợp đồng PENDING_PAYMENT: Chỉ có DUY NHẤT 1 hóa đơn trả trước ở trạng thái UNPAID
        if (contractObj.status === "PENDING_PAYMENT") {
            const invDate = new Date(now.getTime() - 6 * 3600000);
            const invId = invoiceId(invoiceCounter++);
            invoiceInserts.push({
                id: invId,
                invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: custId,
                contractId: cId,
                billingPeriodId: null,
                providerId: provId,
                total: serviceAmount,
                status: "UNPAID",
                purpose: "CONTRACT_PREPAYMENT" as const,
                createdAt: invDate,
                updatedAt: invDate,
            });
            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: extPriceId,
                quantity: 1,
                unit: unitLabel,
                unitPrice: serviceAmount,
                amount: serviceAmount,
                createdAt: invDate,
            });
            continue;
        }

        for (let m = 0; m < 6; m++) {
            const day = 10 + (extC % 15);
            const invDate = new Date(now.getFullYear(), now.getMonth() - (5 - m), day);
            const invId = invoiceId(invoiceCounter++);
            const assignedPeriodId = findMatchingPeriodId(contractObj, invDate);

            let invStatus: InvoiceStatus = "PAID";
            if (m === 5) {
                if (extC % 4 === 0) invStatus = "UNPAID";
                else if (extC % 6 === 0) invStatus = "OVERDUE";
                else invStatus = "PAID";
            } else if (m === 4 && extC % 7 === 0) {
                invStatus = "OVERDUE";
            }

            invoiceInserts.push({
                id: invId,
                invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: custId,
                contractId: cId,
                billingPeriodId: assignedPeriodId,
                providerId: provId,
                total: serviceAmount,
                status: invStatus,
                createdAt: invDate,
                updatedAt: invStatus === "PAID" ? new Date(invDate.getTime() + 86400000) : invDate,
            });

            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: extPriceId,
                quantity: 1,
                unit: unitLabel,
                unitPrice: serviceAmount,
                amount: serviceAmount,
                createdAt: invDate,
            });

            if (invStatus === "PAID") {
                const paymentDate = (m === 5)
                    ? new Date(now.getTime() - ((extC % 6) + 1) * 3600000)
                    : new Date(invDate.getTime() + 3600000);

                paymentInserts.push({
                    id: paymentId(paymentCounter++),
                    invoiceId: invId,
                    paymentMethod: extC % 2 === 0 ? "TRANSFER" : "CASH",
                    paymentLinkId: `PAYLINK-${invId.substring(invId.length - 8)}`,
                    status: "SUCCESS" as PaymentStatus,
                    paidAt: paymentDate,
                    createdAt: paymentDate,
                });
            }
        }
    }

    // --- C. HÓA ĐƠN ĐA DẠNG DÀNH RIÊNG CHO PROVIDER 26 (support@vinhomes.vn - EXTERNAL_SERVICE) ---
    // Mỗi hóa đơn gắn với đúng hợp đồng ACTIVE (136, 152, 183..188), đúng customerId, đúng servicePriceId và đúng BillingPeriod!
    const p26Id = providerId(26);
    const p26ActiveContracts = [136, 152, 183, 184, 185, 186, 187, 188]
        .map((num) => contractMap.get(contractId(num)))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));

    // Dữ liệu 6 tháng cho Provider 26: T6 -> T10 tăng trưởng đạt 46.5M; T11 đạt 22.5M kèm 16.0M nợ cước
    const p26MonthlyProfiles = [
        { monthOffset: 5, totalPaid: 18500000, invoicesCount: 4 },
        { monthOffset: 4, totalPaid: 26000000, invoicesCount: 6 },
        { monthOffset: 3, totalPaid: 33500000, invoicesCount: 8 },
        { monthOffset: 2, totalPaid: 41000000, invoicesCount: 10 },
        { monthOffset: 1, totalPaid: 46500000, invoicesCount: 12 },
    ];

    for (const profile of p26MonthlyProfiles) {
        const invDate = new Date(now.getFullYear(), now.getMonth() - profile.monthOffset, 12);
        const invAmountPerItem = Math.floor(profile.totalPaid / profile.invoicesCount);
        for (let i = 0; i < profile.invoicesCount; i++) {
            const invId = invoiceId(invoiceCounter++);
            const assignedContract = p26ActiveContracts[i % p26ActiveContracts.length];
            const itemPriceId = assignedContract.services?.[0]?.servicePriceId || servicePriceId(56);
            const itemUnit = priceMap.get(itemPriceId)?.unit || "gói";
            const subInvDate = new Date(invDate.getTime() + i * 86400000);
            const assignedPeriodId = findMatchingPeriodId(assignedContract, subInvDate);

            invoiceInserts.push({
                id: invId,
                invoiceNumber: `HDDV-${subInvDate.getFullYear()}${String(subInvDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: assignedContract.customerId,
                contractId: assignedContract.id,
                billingPeriodId: assignedPeriodId,
                providerId: p26Id,
                total: invAmountPerItem,
                status: "PAID" as InvoiceStatus,
                createdAt: subInvDate,
                updatedAt: new Date(subInvDate.getTime() + 3600000),
            });

            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: itemPriceId,
                quantity: 1,
                unit: itemUnit,
                unitPrice: invAmountPerItem,
                amount: invAmountPerItem,
                createdAt: subInvDate,
            });

            paymentInserts.push({
                id: paymentId(paymentCounter++),
                invoiceId: invId,
                paymentMethod: i % 2 === 0 ? "TRANSFER" : "CASH",
                paymentLinkId: `PAYLINK-${invId.substring(invId.length - 8)}`,
                status: "SUCCESS" as PaymentStatus,
                paidAt: new Date(subInvDate.getTime() + 3600000),
                createdAt: new Date(subInvDate.getTime() + 3600000),
            });
        }
    }

    // Tháng hiện tại (monthOffset: 0):
    // 1. 6 Hóa đơn PAID (Tổng: 22.500.000 đ)
    const p26PaidCurrentAmounts = [4000000, 3500000, 4500000, 3500000, 3500000, 3500000];
    p26PaidCurrentAmounts.forEach((amt, idx) => {
        const invId = invoiceId(invoiceCounter++);
        const assignedContract = p26ActiveContracts[idx % p26ActiveContracts.length];
        const itemPriceId = assignedContract.services?.[0]?.servicePriceId || servicePriceId(56);
        const itemUnit = priceMap.get(itemPriceId)?.unit || "gói";
        const invDate = new Date(now.getFullYear(), now.getMonth(), 2 + idx * 3);
        const assignedPeriodId = findMatchingPeriodId(assignedContract, invDate);

        invoiceInserts.push({
            id: invId,
            invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: assignedContract.customerId,
            contractId: assignedContract.id,
            billingPeriodId: assignedPeriodId,
            providerId: p26Id,
            total: amt,
            status: "PAID" as InvoiceStatus,
            createdAt: invDate,
            updatedAt: new Date(invDate.getTime() + 3600000),
        });

        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: invId,
            servicePriceId: itemPriceId,
            quantity: 1,
            unit: itemUnit,
            unitPrice: amt,
            amount: amt,
            createdAt: invDate,
        });

        paymentInserts.push({
            id: paymentId(paymentCounter++),
            invoiceId: invId,
            paymentMethod: "TRANSFER",
            paymentLinkId: `PAYLINK-${invId.substring(invId.length - 8)}`,
            status: "SUCCESS" as PaymentStatus,
            paidAt: new Date(invDate.getTime() + 3600000),
            createdAt: new Date(invDate.getTime() + 3600000),
        });
    });

    // 2. 2 Hóa đơn UNPAID (Tổng: 6.500.000 đ)
    const p26UnpaidCurrentAmounts = [3000000, 3500000];
    p26UnpaidCurrentAmounts.forEach((amt, idx) => {
        const invId = invoiceId(invoiceCounter++);
        const assignedContract = p26ActiveContracts[(idx + 2) % p26ActiveContracts.length];
        const itemPriceId = assignedContract.services?.[0]?.servicePriceId || servicePriceId(56);
        const itemUnit = priceMap.get(itemPriceId)?.unit || "gói";
        const invDate = new Date(now.getTime() - (3 + idx * 2) * 86400000);
        const assignedPeriodId = findMatchingPeriodId(assignedContract, invDate);

        invoiceInserts.push({
            id: invId,
            invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: assignedContract.customerId,
            contractId: assignedContract.id,
            billingPeriodId: assignedPeriodId,
            providerId: p26Id,
            total: amt,
            status: "UNPAID" as InvoiceStatus,
            createdAt: invDate,
            updatedAt: invDate,
        });

        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: invId,
            servicePriceId: itemPriceId,
            quantity: 1,
            unit: itemUnit,
            unitPrice: amt,
            amount: amt,
            createdAt: invDate,
        });
    });

    // 3. 2 Hóa đơn OVERDUE (Tổng: 9.500.000 đ - Quá hạn 15-17 ngày)
    const p26OverdueCurrentAmounts = [4500000, 5000000];
    p26OverdueCurrentAmounts.forEach((amt, idx) => {
        const invId = invoiceId(invoiceCounter++);
        const assignedContract = p26ActiveContracts[(idx + 4) % p26ActiveContracts.length];
        const itemPriceId = assignedContract.services?.[0]?.servicePriceId || servicePriceId(56);
        const itemUnit = priceMap.get(itemPriceId)?.unit || "gói";
        const invDate = new Date(now.getTime() - (15 + idx * 2) * 86400000);
        const assignedPeriodId = findMatchingPeriodId(assignedContract, invDate);

        invoiceInserts.push({
            id: invId,
            invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: assignedContract.customerId,
            contractId: assignedContract.id,
            billingPeriodId: assignedPeriodId,
            providerId: p26Id,
            total: amt,
            status: "OVERDUE" as InvoiceStatus,
            createdAt: invDate,
            updatedAt: invDate,
        });

        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: invId,
            servicePriceId: itemPriceId,
            quantity: 1,
            unit: itemUnit,
            unitPrice: amt,
            amount: amt,
            createdAt: invDate,
        });
    });

    // Insert theo chunks
    for (let i = 0; i < readingInserts.length; i += 1000) {
        await prisma.meterReading.createMany({ data: readingInserts.slice(i, i + 1000), skipDuplicates: true });
    }
    for (let i = 0; i < usageInserts.length; i += 1000) {
        await prisma.serviceUsage.createMany({ data: usageInserts.slice(i, i + 1000), skipDuplicates: true });
    }
    for (let i = 0; i < invoiceInserts.length; i += 500) {
        await prisma.invoice.createMany({ data: invoiceInserts.slice(i, i + 500), skipDuplicates: true });
    }
    for (let i = 0; i < invoiceItemInserts.length; i += 1000) {
        await prisma.invoiceItem.createMany({ data: invoiceItemInserts.slice(i, i + 1000), skipDuplicates: true });
    }
    for (let i = 0; i < paymentInserts.length; i += 500) {
        await prisma.payment.createMany({ data: paymentInserts.slice(i, i + 500), skipDuplicates: true });
    }

    // 4. TẠO BẢN GHI SỔ CÁI DOANH THU (LEDGER) & ĐỢT CHI TRẢ (PAYOUT BATCH)
    // Đảm bảo đồng bộ 100% giữa Dashboard (Doanh thu đã thu, Tăng trưởng, Dòng tiền) và Trang Doanh thu (Doanh thu tích lũy, Đã chuyển, Chờ chuyển)
    const ledgerInserts: any[] = [];
    const batchInserts: any[] = [];
    let ledgerCounter = 1;
    let batchCounter = 1;

    // A. Bút toán INCOME cho từng hóa đơn đã thanh toán (PAID)
    const paidInvoicesList = invoiceInserts.filter((inv) => inv.status === "PAID");
    const paymentMap = new Map<string, any>();
    for (const p of paymentInserts) {
        if (p.status === "SUCCESS") {
            paymentMap.set(p.invoiceId, p);
        }
    }

    for (const inv of paidInvoicesList) {
        const pay = paymentMap.get(inv.id);
        const completedDate = pay?.paidAt || inv.updatedAt || inv.createdAt;
        const recordedDate = pay?.createdAt || inv.createdAt;

        ledgerInserts.push({
            id: ledgerId(ledgerCounter++),
            providerId: inv.providerId,
            invoiceId: inv.id,
            payoutBatchId: null,
            type: "INCOME" as LedgerType,
            amount: inv.total,
            currency: "VND",
            status: "SUCCEEDED" as LedgerStatus,
            referenceId: `INVOICE_PAYMENT:${inv.id}`,
            idempotencyKey: `PAYOS_IDEMP:${inv.id}`,
            externalTransactionId: `TXN-PAYOS-${inv.id.substring(inv.id.length - 8)}`,
            errorMessage: null,
            createdAt: recordedDate,
            updatedAt: completedDate,
            completedAt: completedDate,
        });
    }

    // B. Đợt chi trả (PAYOUT BATCH) và bút toán PAYOUT cho toàn bộ hóa đơn PAID (bao gồm tháng hiện tại)
    // Đóng sổ hoàn toàn dữ liệu seed để PayoutsService.findEligibleInvoices() trả về [] và KHÔNG tự động gọi PayOS chuyển tiền cho STK mẫu.
    const providersList = [...new Set(paidInvoicesList.map((inv) => inv.providerId))];

    for (const pid of providersList) {
        const providerInvoices = paidInvoicesList.filter((inv) => inv.providerId === pid);

        // Nhóm hóa đơn đã thanh toán theo từng tháng
        const byMonth = new Map<string, typeof providerInvoices>();
        for (const inv of providerInvoices) {
            const d = new Date(inv.createdAt);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
            if (!byMonth.has(key)) byMonth.set(key, []);
            byMonth.get(key)!.push(inv);
        }

        const sortedMonths = [...byMonth.keys()].sort();
        for (let i = 0; i < sortedMonths.length; i++) {
            const monthKey = sortedMonths[i];
            const monthInvs = byMonth.get(monthKey)!;
            const [year, month] = monthKey.split("-").map(Number);
            const scheduledDate = new Date(year, month, 5, 10, 0, 0);
            const payoutDate = new Date(Math.min(now.getTime(), scheduledDate.getTime()));

            const bId = payoutBatchId(batchCounter++);
            const bCode = `BATCH-${year}${String(month).padStart(2, "0")}-${pid.substring(pid.length - 4)}`;
            batchInserts.push({
                id: bId,
                batchId: bCode,
                status: "COMPLETED" as PayoutBatchStatus,
                createdAt: payoutDate,
            });
            monthInvs.forEach((inv, invIdx) => {
                ledgerInserts.push({
                    id: ledgerId(ledgerCounter++),
                    providerId: pid,
                    invoiceId: inv.id,
                    payoutBatchId: bId,
                    type: "PAYOUT" as LedgerType,
                    amount: inv.total,
                    currency: "VND",
                    status: "SUCCEEDED" as LedgerStatus,
                    referenceId: `PAYOUT:${bCode}:${pid}:${inv.id}`,
                    idempotencyKey: `PAYOUT_IDEMP:${bCode}:${pid}:${inv.id}`,
                    externalTransactionId: invIdx === 0 ? `TXN-PO-${bCode}-${pid.substring(pid.length - 4)}` : null,
                    errorMessage: null,
                    createdAt: payoutDate,
                    updatedAt: payoutDate,
                    completedAt: payoutDate,
                });
            });
        }
    }

    for (let i = 0; i < batchInserts.length; i += 500) {
        await prisma.payoutBatch.createMany({ data: batchInserts.slice(i, i + 500), skipDuplicates: true });
    }
    for (let i = 0; i < ledgerInserts.length; i += 500) {
        await prisma.ledger.createMany({ data: ledgerInserts.slice(i, i + 500), skipDuplicates: true });
    }

    // =========================================================================
    // 5. BỔ SUNG DỮ LIỆU SAGA, OUTBOX (4 TRẠNG THÁI HMAC), INBOX, SPIKE & PENALTY INVOICE
    // =========================================================================
    const hmacSecret = process.env.BILLING_SERVICE_SECRET;
    if (!hmacSecret) throw new Error('BILLING_SERVICE_SECRET is required to sign seeded Billing outbox rows.');
    const canonicalize = (obj: any): string => {
        if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
        if (Array.isArray(obj)) return "[" + obj.map(canonicalize).join(",") + "]";
        return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
    };
    const signOutbox = (eventType: string, aggregateId: string, rev: number, payload: any, occurredAt: Date) => {
        const pJson = typeof payload === "string" ? payload : canonicalize(payload);
        const pHash = crypto.createHash("sha256").update(pJson).digest("hex");
        return crypto.createHmac("sha256", hmacSecret).update(`${eventType}:${aggregateId}:${rev}:${pHash}:${occurredAt.toISOString()}`).digest("hex");
    };

    // 5.1 Kịch bản Prepayment (Contract 169), Saga & Phạt vi phạm (tổng hợp từ tooling/seed-saga.ts)
    const sagaInvoices: Array<{
        id: string;
        num: string;
        cId: string;
        custId: string;
        provId: string;
        spId: string;
        total: number;
        status: InvoiceStatus;
        purpose?: "SERVICE" | "CONTRACT_PREPAYMENT" | "CONTRACT_DEPOSIT";
    }> = [
        { id: "83000000-0000-4000-8000-000000000990", num: "INV-TRIG-PREPAY-169", cId: contractId(169), custId: userId(101), provId: providerId(11), spId: servicePriceId(31), total: 25000, status: "UNPAID" as InvoiceStatus, purpose: "CONTRACT_PREPAYMENT" },
        { id: "83000000-0000-4000-8000-000000000991", num: "INV-SAGA-ACTIVATE-001", cId: "70000000-0000-4000-8000-000000000991", custId: userId(101), provId: providerId(1), spId: servicePriceId(1), total: 16000000, status: "UNPAID" as InvoiceStatus, purpose: "CONTRACT_PREPAYMENT" },
        { id: "83000000-0000-4000-8000-000000000992", num: "INV-SAGA-CANCEL-002", cId: "70000000-0000-4000-8000-000000000992", custId: userId(102), provId: providerId(1), spId: servicePriceId(1), total: 16000000, status: "UNPAID" as InvoiceStatus, purpose: "CONTRACT_PREPAYMENT" },
        { id: "83000000-0000-4000-8000-000000000995", num: "INV-SAGA-FAIL-SIGN-005", cId: "70000000-0000-4000-8000-000000000995", custId: userId(103), provId: providerId(1), spId: servicePriceId(1), total: 16000000, status: "UNPAID" as InvoiceStatus, purpose: "CONTRACT_PREPAYMENT" },
        { id: "83000000-0000-4000-8000-000000000996", num: "INV-PEN-DEMO001", cId: contractId(6), custId: userId(106), provId: providerId(1), spId: servicePriceId(1), total: 400000, status: "UNPAID" as InvoiceStatus, purpose: "SERVICE" },
        // Hóa đơn cho bộ test AI Dispute (HD-AI-LONG-0201 & HD-AI-B2B-0202) để test tool get_contract_billing_summary
        { id: "83000000-0000-4000-8000-000000009501", num: "INV-AI-B2B-PAID-202", cId: contractId(202), custId: userId(101), provId: providerId(1), spId: servicePriceId(1), total: 10000000, status: "PAID" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009502", num: "INV-AI-B2B-OVERDUE-202", cId: contractId(202), custId: userId(101), provId: providerId(1), spId: servicePriceId(1), total: 10000000, status: "OVERDUE" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009503", num: "INV-AI-B2B-UNPAID-202", cId: contractId(202), custId: userId(101), provId: providerId(1), spId: servicePriceId(1), total: 2500000, status: "UNPAID" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009504", num: "INV-AI-LONG-PAID-201", cId: contractId(201), custId: userId(101), provId: providerId(1), spId: servicePriceId(1), total: 12000000, status: "PAID" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009505", num: "INV-AI-LONG-OVERDUE-201", cId: contractId(201), custId: userId(101), provId: providerId(1), spId: servicePriceId(1), total: 12000000, status: "OVERDUE" as InvoiceStatus, purpose: "SERVICE" },
        // Hóa đơn đồng bộ cho các HĐ gia hạn / tất toán (giữ contract(210) không hóa đơn để test case 0 invoice)
        { id: "83000000-0000-4000-8000-000000009601", num: "INV-REN-SETTLED-218", cId: contractId(218), custId: userId(115), provId: providerId(1), spId: servicePriceId(1), total: 16000000, status: "PAID" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009602", num: "INV-REN-UNSETTLED-219", cId: contractId(219), custId: userId(116), provId: providerId(1), spId: servicePriceId(1), total: 16000000, status: "UNPAID" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009603", num: "INV-DV-REN-UNSETTLED-228", cId: contractId(228), custId: userId(112), provId: providerId(26), spId: servicePriceId(56), total: 3500000, status: "OVERDUE" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009604", num: "INV-DV-REN-SETTLED-229", cId: contractId(229), custId: userId(113), provId: providerId(26), spId: servicePriceId(55), total: 3500000, status: "PAID" as InvoiceStatus, purpose: "SERVICE" },
        { id: "83000000-0000-4000-8000-000000009605", num: "INV-REN-READY-PAID-222", cId: contractId(222), custId: userId(118), provId: providerId(1), spId: servicePriceId(1), total: 16000000, status: "PAID" as InvoiceStatus, purpose: "SERVICE" },
    ];
    const sagaInvoiceInserts: any[] = [];
    const sagaInvoiceItemInserts: any[] = [];
    for (let i = 0; i < sagaInvoices.length; i++) {
        const si = sagaInvoices[i];
        const linkedContract = contractMap.get(si.cId);
        const resolvedCustId = linkedContract?.customerId || si.custId;
        const resolvedProvId = linkedContract?.providerId || si.provId;
        const resolvedPriceId = linkedContract?.services?.[0]?.servicePriceId || si.spId;

        sagaInvoiceInserts.push({
            id: si.id,
            invoiceNumber: si.num,
            contractId: si.cId,
            customerId: resolvedCustId,
            providerId: resolvedProvId,
            total: si.total,
            status: si.status,
            purpose: si.purpose ?? ("SERVICE" as const),
            revision: 1,
            createdAt: now,
            updatedAt: now,
        });
        sagaInvoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: si.id,
            servicePriceId: resolvedPriceId,
            quantity: 1,
            unit: si.num.startsWith("INV-PEN") ? "lần" : (si.num.includes("PREPAY") ? "kg" : "tháng"),
            unitPrice: si.total,
            amount: si.total,
            createdAt: now,
        });
    }
    await prisma.invoice.createMany({ data: sagaInvoiceInserts, skipDuplicates: true });
    await prisma.invoiceItem.createMany({ data: sagaInvoiceItemInserts, skipDuplicates: true });

    await prisma.payment.createMany({
        data: [
            {
                id: paymentId(paymentCounter++),
                invoiceId: "83000000-0000-4000-8000-000000000991",
                paymentMethod: "TRANSFER",
                paymentLinkId: "PAYLINK-SAGA-ACTIVATE-001",
                status: "PENDING",
                createdAt: now,
            },
            {
                id: paymentId(paymentCounter++),
                invoiceId: "83000000-0000-4000-8000-000000000996",
                paymentMethod: "TRANSFER",
                paymentLinkId: "PAYLINK-FAILED-DEMO-001",
                status: "FAILED",
                createdAt: new Date(now.getTime() - 3600000),
            },
            {
                id: paymentId(paymentCounter++),
                invoiceId: "83000000-0000-4000-8000-000000009601",
                paymentMethod: "TRANSFER",
                paymentLinkId: "PAYLINK-REN-SETTLED-218",
                status: "SUCCESS",
                paidAt: new Date(now.getTime() - 10 * 86400000),
                createdAt: new Date(now.getTime() - 10 * 86400000),
            },
            {
                id: paymentId(paymentCounter++),
                invoiceId: "83000000-0000-4000-8000-000000009604",
                paymentMethod: "TRANSFER",
                paymentLinkId: "PAYLINK-DV-REN-SETTLED-229",
                status: "SUCCESS",
                paidAt: new Date(now.getTime() - 12 * 86400000),
                createdAt: new Date(now.getTime() - 12 * 86400000),
            },
            {
                id: paymentId(paymentCounter++),
                invoiceId: "83000000-0000-4000-8000-000000009605",
                paymentMethod: "TRANSFER",
                paymentLinkId: "PAYLINK-REN-READY-222",
                status: "SUCCESS",
                paidAt: new Date(now.getTime() - 5 * 86400000),
                createdAt: new Date(now.getTime() - 5 * 86400000),
            },
        ],
        skipDuplicates: true,
    });

    // 5.2 Kịch bản TRIG_METER_SPIKE_ALERT (>= 200% trung bình 3 kỳ gần nhất trên contract(5))
    const spikeContract = contractId(5);
    const spikeRoom = roomId(5);
    const spikeMeter = meterId(1);
    const spikeSeries = [
        { idx: 9901, val: 5000, daysAgo: 90 },
        { idx: 9902, val: 5020, daysAgo: 60 },
        { idx: 9903, val: 5040, daysAgo: 30 },
        { idx: 9904, val: 5060, daysAgo: 2 },
        { idx: 9905, val: 5155, daysAgo: 0 }, // Delta +95 vs avg +20 (475%)
    ];
    await prisma.meterReading.createMany({
        data: spikeSeries.map((s) => ({
            id: readingId(s.idx),
            roomId: spikeRoom,
            contractId: spikeContract,
            meterId: spikeMeter,
            recordedBy: userId(201),
            value: s.val,
            source: "MANUAL" as ReadingSource,
            status: "VALID" as ReadingStatus,
            createdAt: new Date(now.getTime() - s.daysAgo * 86400000),
            updatedAt: new Date(now.getTime() - s.daysAgo * 86400000),
        })),
        skipDuplicates: true,
    });

    // 5.3 OutboxMessage (mẫu PUBLISHED hợp lệ, DEAD_LETTER tampered guard, DEAD_LETTER retry exhausted) + Inbox + IdempotencyRecord
    // Lưu ý: Đặt status = PUBLISHED / DEAD_LETTER để OutboxPoller không tự động phát event thanh toán khống cho hóa đơn đang UNPAID khi vừa bật server.
    const validOutboxAt = new Date(now.getTime() - 120000);
    const validSagaPayload = { invoiceId: "83000000-0000-4000-8000-000000000991", contractId: "70000000-0000-4000-8000-000000000991", amount: 16000000, paymentMethod: "TRANSFER" };
    await prisma.outboxMessage.createMany({
        data: [
            {
                id: "90000000-0000-4000-8000-000000000001",
                messageKind: "EVENT",
                messageType: "billing.invoice_paid.v1",
                source: "urn:servicehub:billing-service",
                subject: "83000000-0000-4000-8000-000000000991",
                orderingKey: "70000000-0000-4000-8000-000000000991",
                aggregateType: "Invoice",
                aggregateId: "83000000-0000-4000-8000-000000000991",
                aggregateRevision: 1,
                payload: validSagaPayload,
                rowSignature: signOutbox("billing.invoice_paid.v1", "83000000-0000-4000-8000-000000000991", 1, validSagaPayload, validOutboxAt),
                correlationId: "90000000-0000-4000-8000-000000000001",
                status: "PUBLISHED",
                publishAttemptCount: 1,
                occurredAt: validOutboxAt,
                publishedAt: validOutboxAt,
            },
            {
                id: "90000000-0000-4000-8000-000000000002",
                messageKind: "EVENT",
                messageType: "billing.invoice_paid.v1",
                source: "urn:servicehub:billing-service",
                subject: "83000000-0000-4000-8000-000000000992",
                orderingKey: "70000000-0000-4000-8000-000000000992",
                aggregateType: "Invoice",
                aggregateId: "83000000-0000-4000-8000-000000000992",
                aggregateRevision: 1,
                payload: { invoiceId: "83000000-0000-4000-8000-000000000992", amount: 999999999, hackerNote: "Tampered test row" },
                rowSignature: "tampered_fake_signature_hash_for_security_test",
                correlationId: "90000000-0000-4000-8000-000000000002",
                status: "QUARANTINED",
                quarantineReason: "SIGNATURE_TAMPERED",
                publishAttemptCount: 5,
                lastErrorCode: "SIGNATURE_TAMPERED",
                lastErrorMessage: "Row signature mismatch detected in seed tamper sample",
                occurredAt: now,
            },
            {
                id: "90000000-0000-4000-8000-000000000003",
                messageKind: "EVENT",
                messageType: "billing.invoice_paid.v1",
                source: "urn:servicehub:billing-service",
                subject: "83000000-0000-4000-8000-000000000995",
                orderingKey: "70000000-0000-4000-8000-000000000995",
                aggregateType: "Invoice",
                aggregateId: "83000000-0000-4000-8000-000000000995",
                aggregateRevision: 1,
                payload: { invoiceId: "83000000-0000-4000-8000-000000000995" },
                rowSignature: "dead_letter_signature",
                correlationId: "90000000-0000-4000-8000-000000000003",
                status: "QUARANTINED",
                quarantineReason: "MAX_ATTEMPTS",
                publishAttemptCount: 5,
                lastErrorCode: "BROKER_UNAVAILABLE",
                lastErrorMessage: "Simulated quarantine poison-pill guard record",
                occurredAt: new Date(now.getTime() - 3600000),
            },
            {
                id: "90000000-0000-4000-8000-000000000004",
                messageKind: "EVENT",
                messageType: "metering.spike_detected.v1",
                source: "urn:servicehub:billing-service",
                subject: readingId(9905),
                orderingKey: spikeContract,
                aggregateType: "MeterReading",
                aggregateId: readingId(9905),
                aggregateRevision: 1,
                payload: { contractId: spikeContract, ratioPercent: 475, currentConsumption: 95, averageConsumption: 20 },
                rowSignature: "published_signature",
                correlationId: "90000000-0000-4000-8000-000000000004",
                status: "PUBLISHED",
                publishAttemptCount: 1,
                occurredAt: new Date(now.getTime() - 1800000),
                publishedAt: new Date(now.getTime() - 1799000),
            },
        ],
        skipDuplicates: true,
    });

    await prisma.inboxMessage.create({
        data: {
            consumerName: "billing-penalty-imposed-consumer",
            source: "urn:servicehub:contract-service",
            messageId: "90000000-0000-4000-8000-000000000601",
            messageKind: "EVENT",
            messageType: "billing.penalty_imposed.v1",
            aggregateType: "Contract",
            aggregateId: contractId(6),
            payloadHash: "0000000000000000000000000000000000000000000000000000000000000601",
            status: "PROCESSED",
            receivedAt: new Date(now.getTime() - 3600000),
            processedAt: now,
        },
    });

    await prisma.idempotencyRecord.create({
        data: {
            scope: "PAYOS_WEBHOOK",
            key: "PAYLINK-SAGA-PROCESSED-999",
            actorId: userId(101),
            requestHash: crypto.createHash("sha256").update(JSON.stringify({ orderCode: 999999, amount: 16000000 })).digest("hex"),
            status: "COMPLETED",
            responseSnapshot: { code: "00", desc: "success" },
            createdAt: new Date(now.getTime() - 600000),
            expiresAt: new Date(now.getTime() + 86400000),
        },
    });

    console.log(`✅ Seed Billing Service thành công:`);
    console.log(`   - ${meterInserts.length} Đồng hồ đo điện và nước.`);
    console.log(`   - ${readingInserts.length + spikeSeries.length} Lần ghi chỉ số tiêu thụ (gồm chuỗi Spike 475%).`);
    console.log(`   - ${usageInserts.length} Bản ghi ServiceUsage chu kỳ.`);
    console.log(`   - ${invoiceInserts.length + sagaInvoices.length} Hóa đơn (PAID, UNPAID, OVERDUE, PENALTY INV-PEN & 3 Saga).`);
    console.log(`   - ${invoiceItemInserts.length + sagaInvoices.length} Chi tiết mục hóa đơn.`);
    console.log(`   - ${paymentInserts.length + 2} Giao dịch thanh toán (TRANSFER, CASH, CARD - SUCCESS/FAILED/PENDING).`);
    console.log(`   - ${batchInserts.length} Đợt chi trả PayoutBatch.`);
    console.log(`   - ${ledgerInserts.length} Bút toán sổ cái Ledger + 4 OutboxMessage + Inbox + IdempotencyRecord.`);
    console.log(`   - Đã dọn sạch ${clearedRedisKeys} khóa Redis liên quan đến payout/refund.`);
}

main()
    .catch((e) => {
        console.error("❌ Lỗi seed Billing Service:", e);
        process.exit(1);
    })
    .finally(async () => {
        await Promise.all([
            prisma.$disconnect(),
            contractPrisma.$disconnect(),
            catalogPrisma.$disconnect(),
            identityPrisma.$disconnect(),
        ]);
    });
