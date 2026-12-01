import { PrismaClient, InvoiceStatus, PaymentMethod, PaymentStatus, ReadingSource, ReadingStatus, MeterStatus, LedgerType, LedgerStatus, PayoutBatchStatus } from "@prisma/client-billing";

const prisma = new PrismaClient();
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

async function main() {
    console.log("--> Đang seed Billing Service...");

    // 1. CLEAR DỮ LIỆU CŨ THEO ĐÚNG THỨ TỰ PHỤ THUỘC (Ledger tham chiếu Invoice & PayoutBatch)
    await prisma.ledger.deleteMany();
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
        const pNum = Math.floor((cNum - 1) / 12) + 1; // Provider 1 -> 10
        const custId = userId(101 + ((cNum - 1) % 60));
        const rId = roomId(((pNum - 1) * 40) + ((cNum - 1) % 12) + 1);
        const cIdx = ((cNum - 1) % 12) + 1; // 1 to 12

        // Chỉ seed hóa đơn cho các hợp đồng đang ACTIVE (cIdx 5 đến 10) hoặc PENDING_PAYMENT (cIdx 4)
        // cIdx 1, 2 là DRAFT; cIdx 3 là PENDING_SIGNATURE; cIdx 11, 12 là EXPIRED/TERMINATED
        if (cIdx < 4 || cIdx > 10) {
            continue;
        }

        const housingPriceId = servicePriceId((pNum - 1) * 3 + 1);
        const elecPriceId = servicePriceId((pNum - 1) * 3 + 2);
        const waterPriceId = servicePriceId((pNum - 1) * 3 + 3);

        const baseRent = propertyBaseRents[pNum - 1];

        // Hợp đồng PENDING_PAYMENT: Chỉ có duy nhất 1 hóa đơn tiền đặt cọc giữ chỗ ở trạng thái UNPAID
        if (cIdx === 4) {
            const depInvId = invoiceId(invoiceCounter++);
            invoiceInserts.push({
                id: depInvId,
                invoiceNumber: `HDCOC-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: custId,
                contractId: cId,
                billingPeriodId: null,
                providerId: providerId(pNum),
                total: baseRent,
                status: "UNPAID",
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
        const contractStartDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
        invoiceInserts.push({
            id: depInvId,
            invoiceNumber: `HDCOC-${contractStartDate.getFullYear()}${String(contractStartDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: custId,
            contractId: cId,
            billingPeriodId: null,
            providerId: providerId(pNum),
            total: baseRent,
            status: "PAID",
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
                recordedBy: userId(1),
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
                recordedBy: userId(1),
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
                recordedBy: userId(1),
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
                recordedBy: userId(1),
                value: endWaterVal,
                imgUrl: waterMeterPhotos[endWaterId.charCodeAt(endWaterId.length - 1) % waterMeterPhotos.length],
                source: "IMAGE" as ReadingSource,
                status: "VALID" as ReadingStatus,
                createdAt: invoiceDate,
                updatedAt: invoiceDate,
            });

            // Ghi nhận ServiceUsage
            const assignedPeriodId = periodId((cNum - 1) * 12 + m + 1);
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
            // m = 4 (tháng trước): 85% PAID, 15% OVERDUE
            // m = 5 (tháng hiện tại): 40% PAID, 50% UNPAID, 10% OVERDUE
            let invStatus: InvoiceStatus = "PAID";
            if (m === 4 && cNum % 7 === 0) {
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
                providerId: providerId(pNum),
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
        const pNum = 11 + ((extC - 121) % 16); // Provider 11 -> 26
        if (pNum === 26) {
            continue; // Provider 26 (support@vinhomes.vn) được xử lý cấu hình đa dạng ở Khối C riêng biệt
        }
        const custId = userId(101 + ((extC * 3) % 60));
        const extPriceMap: Record<number, number> = { 11: 31, 12: 33, 13: 35, 14: 37, 15: 39, 16: 41, 17: 43, 18: 45, 19: 47, 20: 48, 21: 50, 22: 51, 23: 52, 24: 53, 25: 54, 26: 56 };
        const extPriceId = servicePriceId(extPriceMap[pNum] || 31);
        const extIdx = extC - 120;

        let status: "DRAFT" | "PENDING_SIGNATURE" | "ACTIVE" | "PENDING_PAYMENT" | "CANCELLED" = "ACTIVE";
        if (extIdx <= 5) {
            status = "DRAFT";
        } else if (extIdx <= 8) {
            status = "PENDING_SIGNATURE";
        } else if (extIdx <= 10) {
            status = "PENDING_PAYMENT";
        } else if (extIdx > 35) {
            status = "CANCELLED";
        }

        // Hợp đồng DRAFT, PENDING_SIGNATURE, CANCELLED: Tuyệt đối KHÔNG có hóa đơn quá khứ
        if (status === "DRAFT" || status === "PENDING_SIGNATURE" || status === "CANCELLED") {
            continue;
        }

        // Hợp đồng PENDING_PAYMENT: Chỉ có DUY NHẤT 1 hóa đơn trả trước ở trạng thái UNPAID
        if (status === "PENDING_PAYMENT") {
            const invDate = new Date(now.getTime() - 6 * 3600000);
            const invId = invoiceId(invoiceCounter++);
            const serviceAmount = 250000 + ((extC % 5) * 150000);
            invoiceInserts.push({
                id: invId,
                invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: custId,
                contractId: cId,
                billingPeriodId: null,
                providerId: providerId(pNum),
                total: serviceAmount,
                status: "UNPAID",
                createdAt: invDate,
                updatedAt: invDate,
            });
            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: extPriceId,
                quantity: 1,
                unit: "gói",
                unitPrice: serviceAmount,
                amount: serviceAmount,
                createdAt: invDate,
            });
            continue;
        }

        for (let m = 0; m < 6; m++) {
            const invDate = new Date(now.getFullYear(), now.getMonth() - (5 - m), 10 + (extC % 15));
            const invId = invoiceId(invoiceCounter++);
            const serviceAmount = 250000 + ((extC % 5) * 150000); // 250k -> 850k

            let invStatus: InvoiceStatus = "PAID";
            if (m === 5) {
                if (pNum === 26) {
                    const step = Math.floor((extC - 121) / 16);
                    if (step === 0) invStatus = "PAID";
                    else if (step === 1) invStatus = "UNPAID";
                    else invStatus = "OVERDUE";
                } else if (extC % 4 === 0) invStatus = "UNPAID";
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
                billingPeriodId: null,
                providerId: providerId(pNum),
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
                unit: "gói",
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
    const p26Id = providerId(26);
    const p26Contract1 = contractId(136); // HD-DV-0136 (Gói Vệ sinh định kỳ sắp hết hạn sau 5 ngày)
    const p26Contract2 = contractId(152); // HD-DV-0152 (Gói Giặt rèm & bảo dưỡng)
    const p26PriceId = servicePriceId(56);

    // Dữ liệu 6 tháng cho Provider 26: T6 -> T10 tăng trưởng đạt 46.5M; T11 đạt 22.5M kèm 16.0M nợ cước
    const p26MonthlyProfiles = [
        { monthOffset: 5, totalPaid: 18500000, invoicesCount: 4 }, // T6 (5 tháng trước)
        { monthOffset: 4, totalPaid: 26000000, invoicesCount: 6 }, // T7 (4 tháng trước)
        { monthOffset: 3, totalPaid: 33500000, invoicesCount: 8 }, // T8 (3 tháng trước)
        { monthOffset: 2, totalPaid: 41000000, invoicesCount: 10 }, // T9 (2 tháng trước)
        { monthOffset: 1, totalPaid: 46500000, invoicesCount: 12 }, // T10 (1 tháng trước)
    ];

    for (const profile of p26MonthlyProfiles) {
        const invDate = new Date(now.getFullYear(), now.getMonth() - profile.monthOffset, 12);
        const invAmountPerItem = Math.floor(profile.totalPaid / profile.invoicesCount);
        for (let i = 0; i < profile.invoicesCount; i++) {
            const invId = invoiceId(invoiceCounter++);
            const assignedContract = (i % 2 === 0) ? p26Contract1 : p26Contract2;
            const custId = userId(101 + ((i * 7 + profile.monthOffset) % 50));
            const subInvDate = new Date(invDate.getTime() + i * 86400000);

            invoiceInserts.push({
                id: invId,
                invoiceNumber: `HDDV-${subInvDate.getFullYear()}${String(subInvDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
                customerId: custId,
                contractId: assignedContract,
                billingPeriodId: null,
                providerId: p26Id,
                total: invAmountPerItem,
                status: "PAID" as InvoiceStatus,
                createdAt: subInvDate,
                updatedAt: new Date(subInvDate.getTime() + 3600000),
            });

            invoiceItemInserts.push({
                id: invoiceItemId(invoiceItemCounter++),
                invoiceId: invId,
                servicePriceId: p26PriceId,
                quantity: 1,
                unit: "gói",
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

    // Tháng hiện tại (T11 / monthOffset: 0):
    // 1. 6 Hóa đơn PAID (Tổng: 22.500.000 đ)
    const p26PaidCurrentAmounts = [4000000, 3500000, 4500000, 3500000, 3500000, 3500000];
    p26PaidCurrentAmounts.forEach((amt, idx) => {
        const invId = invoiceId(invoiceCounter++);
        const assignedContract = (idx % 2 === 0) ? p26Contract1 : p26Contract2;
        const custId = userId(101 + ((idx * 9) % 50));
        const invDate = new Date(now.getFullYear(), now.getMonth(), 2 + idx * 3);

        invoiceInserts.push({
            id: invId,
            invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: custId,
            contractId: assignedContract,
            billingPeriodId: null,
            providerId: p26Id,
            total: amt,
            status: "PAID" as InvoiceStatus,
            createdAt: invDate,
            updatedAt: new Date(invDate.getTime() + 3600000),
        });

        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: invId,
            servicePriceId: p26PriceId,
            quantity: 1,
            unit: "gói",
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
        const assignedContract = (idx === 0) ? p26Contract1 : p26Contract2;
        const custId = userId(120 + idx);
        const invDate = new Date(now.getTime() - (3 + idx * 2) * 86400000); // 3-5 ngày trước

        invoiceInserts.push({
            id: invId,
            invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: custId,
            contractId: assignedContract,
            billingPeriodId: null,
            providerId: p26Id,
            total: amt,
            status: "UNPAID" as InvoiceStatus,
            createdAt: invDate,
            updatedAt: invDate,
        });

        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: invId,
            servicePriceId: p26PriceId,
            quantity: 1,
            unit: "gói",
            unitPrice: amt,
            amount: amt,
            createdAt: invDate,
        });
    });

    // 3. 2 Hóa đơn OVERDUE (Tổng: 9.500.000 đ - Quá hạn 12-15 ngày)
    const p26OverdueCurrentAmounts = [4500000, 5000000];
    p26OverdueCurrentAmounts.forEach((amt, idx) => {
        const invId = invoiceId(invoiceCounter++);
        const assignedContract = (idx === 0) ? p26Contract1 : p26Contract2;
        const custId = userId(130 + idx);
        const invDate = new Date(now.getTime() - (15 + idx * 2) * 86400000); // 15-17 ngày trước

        invoiceInserts.push({
            id: invId,
            invoiceNumber: `HDDV-${invDate.getFullYear()}${String(invDate.getMonth() + 1).padStart(2, "0")}-${String(invoiceCounter).padStart(5, "0")}`,
            customerId: custId,
            contractId: assignedContract,
            billingPeriodId: null,
            providerId: p26Id,
            total: amt,
            status: "OVERDUE" as InvoiceStatus,
            createdAt: invDate,
            updatedAt: invDate,
        });

        invoiceItemInserts.push({
            id: invoiceItemId(invoiceItemCounter++),
            invoiceId: invId,
            servicePriceId: p26PriceId,
            quantity: 1,
            unit: "gói",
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

    // B. Đợt chi trả (PAYOUT BATCH) và bút toán PAYOUT cho các tháng quá khứ
    // - Các tháng trước: 100% chi trả thành công (SUCCEEDED / COMPLETED), không để batch PROCESSING để tránh lỗi reconcile PayOS
    // - Tháng hiện tại: Tiền vừa thu tháng này nằm ở availableBalance ("Còn chờ chuyển")
    const providersList = [...new Set(paidInvoicesList.map((inv) => inv.providerId))];
    const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    for (const pid of providersList) {
        const providerInvoices = paidInvoicesList.filter((inv) => inv.providerId === pid);
        const historicalInvoices = providerInvoices.filter((inv) => new Date(inv.createdAt) < currentMonthStart);

        // Nhóm hóa đơn lịch sử theo từng tháng
        const byMonth = new Map<string, typeof historicalInvoices>();
        for (const inv of historicalInvoices) {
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
            const payoutDate = new Date(year, month, 5, 10, 0, 0); // Ngày 5 tháng kế tiếp

            const bId = payoutBatchId(batchCounter++);
            const bCode = `BATCH-${year}${String(month).padStart(2, "0")}-01`;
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

    console.log(`✅ Seed Billing Service thành công:`);
    console.log(`   - ${meterInserts.length} Đồng hồ đo điện và nước.`);
    console.log(`   - ${readingInserts.length} Lần ghi chỉ số tiêu thụ.`);
    console.log(`   - ${usageInserts.length} Bản ghi ServiceUsage chu kỳ.`);
    console.log(`   - ${invoiceInserts.length} Hóa đơn (Đầy đủ PAID, UNPAID, OVERDUE).`);
    console.log(`   - ${invoiceItemInserts.length} Chi tiết mục hóa đơn.`);
    console.log(`   - ${paymentInserts.length} Giao dịch thanh toán (TRANSFER, CASH - SUCCESS/FAILED/PENDING).`);
    console.log(`   - ${batchInserts.length} Đợt chi trả PayoutBatch.`);
    console.log(`   - ${ledgerInserts.length} Bút toán sổ cái Ledger (INCOME & PAYOUT - Đồng bộ 100% với Dashboard & Trang Doanh thu).`);
}

main()
    .catch((e) => {
        console.error("❌ Lỗi seed Billing Service:", e);
        process.exit(1);
    })
    .finally(() => prisma.$disconnect());