import { PrismaClient, NotificationChannel, NotificationStatus, NotificationKind, NotificationTargetType, NotificationTemplateStatus } from "@prisma/client-notification";
import { PrismaClient as ContractClient } from "@prisma/client-contract";
import { PrismaClient as BillingClient } from "@prisma/client-billing";
import { PrismaClient as IdentityClient } from "@prisma/client-identity";

const prisma = new PrismaClient();
const contractPrisma = new ContractClient();
const billingPrisma = new BillingClient();
const identityPrisma = new IdentityClient();
const now = new Date();

// Cross-service UUID generators (Đồng bộ chuẩn 100% với identity, catalog, contract, billing, audit)
const userId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const templateId = (n: number) => `90000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const notificationId = (n: number) => `91000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const templatesData = [
    {
        id: 1,
        code: "TPL_CONTRACT_SIGNING",
        title: "Yêu cầu ký số hợp đồng điện tử",
        content: "Hợp đồng dịch vụ của bạn đã được hoàn thiện. Vui lòng kiểm tra bản thể hiện PDF và thực hiện ký số.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 2,
        code: "TPL_CONTRACT_ACTIVE",
        title: "Hợp đồng đã có hiệu lực pháp lý",
        content: "Chúc mừng! Hợp đồng của bạn đã được các bên ký kết thành công và chính thức có hiệu lực từ hôm nay.",
        channel: "EMAIL" as NotificationChannel,
    },
    {
        id: 3,
        code: "TPL_CONTRACT_EXPIRING",
        title: "Thông báo hợp đồng sắp hết hạn",
        content: "Hợp đồng thuê phòng của bạn sẽ hết hạn trong 30 ngày tới. Vui lòng liên hệ ban quản lý nếu có nhu cầu gia hạn.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 4,
        code: "TPL_INVOICE_NEW",
        title: "Thông báo phát hành hóa đơn kỳ mới",
        content: "Hóa đơn tiền thuê và tiện ích sinh hoạt tháng này đã được lập. Vui lòng thanh toán trước ngày 05.",
        channel: "EMAIL" as NotificationChannel,
    },
    {
        id: 5,
        code: "TPL_PAYMENT_SUCCESS",
        title: "Xác nhận thanh toán thành công",
        content: "Hệ thống ServiceHub đã ghi nhận giao dịch thanh toán thành công. Cảm ơn quý khách!",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 6,
        code: "TPL_PAYMENT_OVERDUE",
        title: "Cảnh báo quá hạn thanh toán",
        content: "Hóa đơn của bạn đã quá hạn thanh toán. Vui lòng hoàn tất nghĩa vụ tài chính để tránh gián đoạn dịch vụ.",
        channel: "SMS" as NotificationChannel,
    },
    {
        id: 7,
        code: "TPL_METER_READING",
        title: "Cập nhật chỉ số điện nước",
        content: "Kỹ thuật viên tòa nhà đã cập nhật chỉ số đồng hồ điện nước mới nhất cho phòng của bạn.",
        channel: "PUSH" as NotificationChannel,
    },
    {
        id: 8,
        code: "TPL_VIOLATION_REPORTED",
        title: "Ghi nhận phản ánh vi phạm nội quy",
        content: "Hệ thống tiếp nhận phản ánh vi phạm liên quan đến hợp đồng của bạn. Vui lòng phối hợp giải quyết.",
        channel: "PUSH" as NotificationChannel,
    },
    {
        id: 9,
        code: "TPL_VIOLATION_RESOLVED",
        title: "Thông báo kết quả xử lý vi phạm",
        content: "Vụ việc vi phạm đã được ban quản trị và các bên liên quan xử lý dứt điểm theo quy chế.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 10,
        code: "TPL_SERVICE_BOOKED",
        title: "Yêu cầu dịch vụ mới từ khách hàng",
        content: "Bạn có một yêu cầu đặt lịch dịch vụ mới cần xác nhận từ khách hàng trên hệ thống.",
        channel: "PUSH" as NotificationChannel,
    },
    {
        id: 11,
        code: "TPL_EKYC_VERIFIED",
        title: "Định danh điện tử eKYC thành công",
        content: "Hồ sơ Căn cước công dân và sinh trắc học khuôn mặt của bạn đã được xác thực cấp độ 2.",
        channel: "EMAIL" as NotificationChannel,
    },
    {
        id: 12,
        code: "TPL_SYSTEM_BROADCAST",
        title: "Thông báo nâng cấp hệ thống định kỳ",
        content: "ServiceHub sẽ tiến hành bảo trì hạ tầng từ 01:00 đến 03:00 sáng mai nhằm nâng cao chất lượng dịch vụ.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 13,
        code: "TPL_COMPLIANCE_WARN",
        title: "Cảnh báo giấy tờ pháp lý sắp hết hạn",
        content: "Giấy tờ tuân thủ pháp lý của nhà cung cấp sắp hết hạn trong vòng 30 ngày tới. Vui lòng cập nhật để tránh gián đoạn.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 14,
        code: "TPL_COMPLIANCE_LOCK",
        title: "Đề xuất khóa quyền do giấy tờ hết hạn",
        content: "Giấy tờ pháp lý bắt buộc đã hết hiệu lực. Vui lòng bổ sung hồ sơ và chờ Admin xét duyệt.",
        channel: "EMAIL" as NotificationChannel,
    },
    {
        id: 15,
        code: "TPL_INTEGRITY_TAMPER",
        title: "CẢNH BÁO AN NINH: Sai lệch chữ ký PDF hợp đồng",
        content: "Phát hiện sai lệch mã băm SHA-256 trên hợp đồng. Hợp đồng đã bị đóng băng khẩn cấp để Admin kiểm tra.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 16,
        code: "TPL_METER_SPIKE_ALERT",
        title: "Cảnh báo tiêu thụ điện/nước đột biến (>= 200%)",
        content: "Chỉ số công tơ kỳ này tăng đột biến so với trung bình 3 kỳ trước. Vui lòng kiểm tra rò rỉ hoặc xác nhận chỉ số.",
        channel: "PUSH" as NotificationChannel,
    },
    {
        id: 17,
        code: "TPL_PII_PURGED",
        title: "Hoàn tất ẩn danh hóa dữ liệu định danh sau 12 tháng",
        content: "Hệ thống đã ẩn danh dữ liệu định danh cá nhân (CCCD/eKYC) sau 12 tháng thanh lý theo Nghị định 13/2023/NĐ-CP.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 18,
        code: "TPL_APPEAL_RESOLVED",
        title: "Khiếu nại vi phạm đã được giải quyết",
        content: "Đơn khiếu nại vi phạm của bạn đã có quyết định xét duyệt chính thức từ Ban quản trị.",
        channel: "IN_APP" as NotificationChannel,
    },
    {
        id: 19,
        code: "TPL_DEPOSIT_REFUND_DUE",
        title: "Mở khóa hoàn trả tiền cọc hợp đồng",
        content: "Hợp đồng đã hoàn tất kỳ hậu kiểm sau thanh lý và đủ điều kiện hoàn trả tiền cọc.",
        channel: "IN_APP" as NotificationChannel,
    },
];

async function main() {
    console.log("--> Đang seed Notification Service...");

    const [allContracts, allInvoices, allCases, allProviders] = await Promise.all([
        contractPrisma.contract.findMany({ select: { id: true, customerId: true, providerId: true, roomId: true, status: true } }),
        billingPrisma.invoice.findMany({ select: { id: true, customerId: true, providerId: true } }),
        contractPrisma.violationCase.findMany({ select: { id: true, providerId: true, contract: { select: { customerId: true } } } }),
        identityPrisma.provider.findMany({ select: { id: true, identityId: true } }),
    ]);
    const providerIdentityMap = new Map(allProviders.map((p) => [p.id, p.identityId]));
    const activeHousingContracts = allContracts.filter((c) => c.status === "ACTIVE" && c.roomId);

    // 1. CLEAR DỮ LIỆU CŨ THEO ĐÚNG THỨ TỰ PHỤ THUỘC
    await prisma.inboxMessage.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.notificationTemplate.deleteMany();

    // 2. TẠO 12 MẪU THÔNG BÁO (NOTIFICATION TEMPLATES)
    await prisma.notificationTemplate.createMany({
        data: templatesData.map(t => ({
            id: templateId(t.id),
            code: t.code,
            title: t.title,
            content: t.content,
            channel: t.channel,
            status: "ACTIVE" as NotificationTemplateStatus,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    // 3. TẠO 600 THÔNG BÁO THỰC TẾ (ĐỒNG BỘ CHỦ THỂ VỚI CONTRACT / INVOICE / VIOLATION)
    const notificationInserts = [];
    let notifCounter = 1;

    for (let i = 1; i <= 600; i++) {
        const notifDbId = notificationId(notifCounter++);
        const tplIdx = ((i - 1) % templatesData.length);
        const tpl = templatesData[tplIdx];

        // Trạng thái thông báo thực tế: 60% READ, 30% SENT, 8% PENDING, 2% FAILED
        let status: NotificationStatus = "READ";
        const rand = i % 100;
        if (rand < 60) status = "READ";
        else if (rand < 90) status = "SENT";
        else if (rand < 98) status = "PENDING";
        else status = "FAILED";

        const pastDate = new Date(Date.now() - (i * 3600000 * 4)); // Trải dài theo các mốc thời gian
        const deliveredAt = status !== "PENDING" ? new Date(pastDate.getTime() + 5000) : null;
        const readAt = status === "READ" ? new Date(pastDate.getTime() + 1800000) : null;

        // Xác định thực thể liên kết và người nhận đồng bộ 100%
        let targetUserId: string;
        let entityType: string | null = null;
        let entityId: string | null = null;

        if ((tpl.code.includes("CONTRACT") || tpl.code === "TPL_DEPOSIT_REFUND_DUE" || tpl.code === "TPL_SERVICE_BOOKED") && allContracts.length > 0) {
            const c = allContracts[(i - 1) % allContracts.length];
            entityType = "CONTRACT";
            entityId = c.id;
            if (i % 10 === 0) targetUserId = userId(1);
            else if (i % 3 === 0) targetUserId = providerIdentityMap.get(c.providerId) || userId(201);
            else targetUserId = c.customerId;
        } else if ((tpl.code.includes("INVOICE") || tpl.code.includes("PAYMENT")) && allInvoices.length > 0) {
            const inv = allInvoices[(i - 1) % allInvoices.length];
            entityType = "INVOICE";
            entityId = inv.id;
            if (i % 10 === 0) targetUserId = userId(1);
            else if (i % 3 === 0) targetUserId = providerIdentityMap.get(inv.providerId) || userId(201);
            else targetUserId = inv.customerId || userId(101);
        } else if ((tpl.code.includes("VIOLATION") || tpl.code.includes("APPEAL")) && allCases.length > 0) {
            const vc = allCases[(i - 1) % allCases.length];
            entityType = "VIOLATION_CASE";
            entityId = vc.id;
            if (i % 10 === 0) targetUserId = userId(1);
            else if (i % 3 === 0) targetUserId = providerIdentityMap.get(vc.providerId) || userId(201);
            else targetUserId = vc.contract.customerId;
        } else if (tpl.code.includes("METER") && activeHousingContracts.length > 0) {
            const c = activeHousingContracts[(i - 1) % activeHousingContracts.length];
            entityType = "CONTRACT";
            entityId = c.id;
            targetUserId = (i % 3 === 0) ? (providerIdentityMap.get(c.providerId) || userId(201)) : c.customerId;
        } else if (tpl.code.includes("COMPLIANCE")) {
            const prov = allProviders[(i - 1) % Math.max(allProviders.length, 1)];
            entityType = "COMPLIANCE";
            entityId = prov?.id || null;
            targetUserId = prov?.identityId || userId(201);
        } else if (tpl.code === "TPL_INTEGRITY_TAMPER") {
            entityType = "CONTRACT";
            entityId = "70000000-0000-4000-8000-000000000181";
            targetUserId = (i % 2 === 0) ? userId(1) : userId(201);
        } else if (tpl.code === "TPL_PII_PURGED") {
            entityType = "CONTRACT";
            entityId = "70000000-0000-4000-8000-000000000179";
            targetUserId = (i % 2 === 0) ? userId(1) : userId(203);
        } else if (i % 10 === 0) {
            targetUserId = userId(1);
        } else if (i % 3 === 0) {
            targetUserId = userId(201 + (i % 25));
        } else {
            targetUserId = userId(101 + (i % 60));
        }

        notificationInserts.push({
            id: notifDbId,
            userId: targetUserId,
            templateId: templateId(tpl.id),
            kind: tpl.code === "TPL_SYSTEM_BROADCAST" ? ("BROADCAST" as NotificationKind) : ("EVENT" as NotificationKind),
            eventType: tpl.code,
            targetType: tpl.code === "TPL_SYSTEM_BROADCAST" ? ("ALL" as NotificationTargetType) : ("USER" as NotificationTargetType),
            actorId: userId(1), // Hệ thống hoặc Admin phát hành
            createdBy: userId(1),
            entityType,
            entityId,
            payload: {
                templateCode: tpl.code,
                targetUserId,
                generatedAt: pastDate.toISOString(),
            },
            title: tpl.title,
            content: tpl.content,
            channel: tpl.channel,
            status,
            sendAt: pastDate,
            deliveredAt,
            readAt,
            createdAt: pastDate,
            updatedAt: readAt || deliveredAt || pastDate,
        });
    }

    // Bổ sung thông báo mẫu từ hệ thống tự động hóa (Trigger / Compliance / Security / Metering)
    const automationSamples = [
        {
            id: notificationId(9001),
            userId: userId(211), // Provider 11 (giấy tờ sắp hết hạn)
            templateId: templateId(13),
            kind: "EVENT" as NotificationKind,
            eventType: "compliance.document_expiring.v1",
            targetType: "USER" as NotificationTargetType,
            actorId: userId(1),
            createdBy: userId(1),
            entityType: "COMPLIANCE",
            entityId: "40000000-0000-4000-8000-000000000011",
            payload: { providerId: "40000000-0000-4000-8000-000000000011", daysRemaining: 15 },
            title: "Cảnh báo giấy phép an toàn sắp hết hạn (15 ngày)",
            content: "Giấy chứng nhận an toàn dịch vụ sẽ hết hạn sau 15 ngày. Vui lòng cập nhật để tránh gián đoạn.",
            channel: "IN_APP" as NotificationChannel,
            status: "SENT" as NotificationStatus,
            sendAt: new Date(now.getTime() - 3600000),
            deliveredAt: new Date(now.getTime() - 3590000),
            readAt: null,
            createdAt: new Date(now.getTime() - 3600000),
            updatedAt: new Date(now.getTime() - 3590000),
        },
        {
            id: notificationId(9002),
            userId: userId(201), // Provider 1 / Vinhomes
            templateId: templateId(15),
            kind: "EVENT" as NotificationKind,
            eventType: "security.integrity_tamper_detected.v1",
            targetType: "USER" as NotificationTargetType,
            actorId: userId(1),
            createdBy: userId(1),
            entityType: "SECURITY",
            entityId: "70000000-0000-4000-8000-000000000181",
            payload: { contractId: "70000000-0000-4000-8000-000000000181", severity: "CRITICAL" },
            title: "CẢNH BÁO AN NINH: Sai lệch chữ ký PDF hợp đồng HD-TAMPER-181",
            content: "Hợp đồng đã bị đóng băng khẩn cấp (ADMIN_SECURITY_UNLOCK) do sai lệch mã băm PDF SHA-256.",
            channel: "IN_APP" as NotificationChannel,
            status: "SENT" as NotificationStatus,
            sendAt: new Date(now.getTime() - 7200000),
            deliveredAt: new Date(now.getTime() - 7190000),
            readAt: null,
            createdAt: new Date(now.getTime() - 7200000),
            updatedAt: new Date(now.getTime() - 7190000),
        },
        {
            id: notificationId(9003),
            userId: userId(105), // Customer dùng chỉ số tăng đột biến
            templateId: templateId(16),
            kind: "EVENT" as NotificationKind,
            eventType: "metering.spike_alert.v1",
            targetType: "USER" as NotificationTargetType,
            actorId: userId(1),
            createdBy: userId(1),
            entityType: "METERING",
            entityId: "70000000-0000-4000-8000-000000000005",
            payload: { contractId: "70000000-0000-4000-8000-000000000005", ratioPercent: 250 },
            title: "Cảnh báo tiêu thụ điện tăng đột biến (250%)",
            content: "Chỉ số công tơ kỳ mới nhất cao gấp 2.5 lần trung bình 3 kỳ trước. Vui lòng kiểm tra thiết bị điện.",
            channel: "PUSH" as NotificationChannel,
            status: "READ" as NotificationStatus,
            sendAt: new Date(now.getTime() - 10800000),
            deliveredAt: new Date(now.getTime() - 10790000),
            readAt: new Date(now.getTime() - 9000000),
            createdAt: new Date(now.getTime() - 10800000),
            updatedAt: new Date(now.getTime() - 9000000),
        },
    ];
    notificationInserts.push(...automationSamples);

    // Insert theo chunks
    for (let i = 0; i < notificationInserts.length; i += 300) {
        await prisma.notification.createMany({
            data: notificationInserts.slice(i, i + 300),
            skipDuplicates: true,
        });
    }

    await prisma.inboxMessage.create({
        data: {
            consumerName: "notification-domain-event-consumer",
            eventId: "90000000-0000-4000-8000-000000000201",
            eventType: "security.integrity_tamper_detected.v1",
            producer: "contract-service",
            orderingKey: "70000000-0000-4000-8000-000000000181",
            status: "PROCESSED",
            receivedAt: new Date(now.getTime() - 7200000),
            processedAt: new Date(now.getTime() - 7190000),
        },
    });

    console.log(`✅ Seed Notification Service thành công:`);
    console.log(`   - ${templatesData.length} Mẫu thông báo hệ thống.`);
    console.log(`   - ${notificationInserts.length} Thông báo thực tế (bao gồm Compliance, Integrity Tamper, Metering Spike & Broadcast).`);
}

main()
    .catch((e) => {
        console.error("❌ Lỗi seed Notification Service:", e);
        process.exit(1);
    })
    .finally(async () => {
        await Promise.all([
            prisma.$disconnect(),
            contractPrisma.$disconnect(),
            billingPrisma.$disconnect(),
            identityPrisma.$disconnect(),
        ]);
    });