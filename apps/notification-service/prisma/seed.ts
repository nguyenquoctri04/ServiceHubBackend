import {
    PrismaClient,
    NotificationChannel,
    NotificationStatus,
    NotificationKind,
    NotificationTargetType,
    NotificationTemplateStatus,
    ConversationType,
    ConversationStatus,
    ConversationMemberRole,
    ChatAttachmentType,
} from "@prisma/client-notification";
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
const conversationId = (n: number) => `92000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const chatMessageId = (n: number) => `93000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const chatAttachmentId = (n: number) => `94000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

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
        contractPrisma.violationCase.findMany({
            select: {
                id: true,
                providerId: true,
                status: true,
                reportedBy: true,
                contract: { select: { customerId: true } },
                appeals: { where: { status: "APPROVED" }, select: { id: true, resolutionNote: true }, take: 1 },
            },
        }),
        identityPrisma.provider.findMany({ select: { id: true, identityId: true } }),
    ]);
    const providerIdentityMap = new Map(allProviders.map((p) => [p.id, p.identityId]));
    const activeHousingContracts = allContracts.filter((c) => c.status === "ACTIVE" && c.roomId);

    // 1. CLEAR DỮ LIỆU CŨ THEO ĐÚNG THỨ TỰ PHỤ THUỘC
    await prisma.chatAttachment.deleteMany();
    await prisma.chatMessage.deleteMany();
    await prisma.conversationMember.deleteMany();
    await prisma.conversation.deleteMany();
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
            source: "urn:servicehub:contract-service",
            messageId: "90000000-0000-4000-8000-000000000201",
            messageKind: "EVENT",
            messageType: "security.integrity_tamper_detected.v1",
            aggregateType: "Contract",
            aggregateId: "70000000-0000-4000-8000-000000000181",
            payloadHash: "0000000000000000000000000000000000000000000000000000000000000201",
            status: "PROCESSED",
            receivedAt: new Date(now.getTime() - 7200000),
            processedAt: new Date(now.getTime() - 7190000),
        },
    });

    // 4. TẠO HỘI THOẠI MẪU (DIRECT + DISPUTE) — ĐỒNG BỘ CHỦ THỂ VỚI IDENTITY & CONTRACT
    let convSeq = 1;
    let msgSeq = 1;
    let attSeq = 1;
    let seededConversationsCount = 0;
    let seededMessagesCount = 0;

    const primaryProviderUser = allProviders[0]?.identityId || userId(201);
    const secondaryProviderUser = allProviders[1]?.identityId || userId(202);
    const adminUser = userId(1);

    const directSamples = [
        {
            customerUserId: userId(101),
            providerUserId: primaryProviderUser,
            messages: [
                {
                    senderId: userId(101),
                    body: "Chào anh/chị, mình muốn hỏi lịch xem phòng và quy trình đặt cọc hợp đồng mới ạ.",
                    offsetMs: 3 * 3600000,
                },
                {
                    senderId: primaryProviderUser,
                    body: "Chào bạn, phòng hiện còn trống và có thể xem trực tiếp vào 14h chiều nay. Tiền cọc tương đương 1 tháng tiền phòng nhé.",
                    offsetMs: 2 * 3600000,
                    attachmentUrl: "https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?w=800",
                },
                {
                    senderId: userId(101),
                    body: "Vâng ạ, chiều nay 14h mình qua xem phòng rồi ký hợp đồng điện tử luôn.",
                    offsetMs: 30 * 60000,
                },
            ],
            customerLastReadOffsetMs: 30 * 60000,
            providerLastReadOffsetMs: 2 * 3600000, // Còn 1 tin chưa đọc phía provider
        },
        {
            customerUserId: userId(102),
            providerUserId: primaryProviderUser,
            messages: [
                {
                    senderId: userId(102),
                    body: "Nhờ nhà cung cấp kiểm tra giúp mình chỉ số đồng hồ nước kỳ tháng này trên hóa đơn mới nhé.",
                    offsetMs: 26 * 3600000,
                },
                {
                    senderId: primaryProviderUser,
                    body: "Mình đã đối chiếu ảnh chốt số lúc 09:00 sáng nay, chỉ số khớp với thực tế tại đồng hồ hành lang tầng 3 bạn nhé.",
                    offsetMs: 24 * 3600000,
                },
            ],
            customerLastReadOffsetMs: 24 * 3600000,
            providerLastReadOffsetMs: 24 * 3600000,
        },
        {
            customerUserId: userId(103),
            providerUserId: secondaryProviderUser,
            messages: [
                {
                    senderId: userId(103),
                    body: "Bên mình sắp hết hạn hợp đồng dịch vụ vệ sinh định kỳ, nhờ bạn gửi báo giá gia hạn 6 tháng.",
                    offsetMs: 5 * 3600000,
                },
                {
                    senderId: secondaryProviderUser,
                    body: "Chào bạn, bên mình giữ nguyên đơn giá ưu đãi cũ và tặng thêm 1 buổi tổng vệ sinh đầu kỳ khi gia hạn 6 tháng.",
                    offsetMs: 15 * 60000,
                },
            ],
            customerLastReadOffsetMs: 5 * 3600000, // Còn 1 tin chưa đọc phía customer
            providerLastReadOffsetMs: 15 * 60000,
        },
    ];

    for (const sample of directSamples) {
        if (sample.customerUserId === sample.providerUserId) continue;
        const cId = conversationId(convSeq++);
        const lastMessageAt = new Date(now.getTime() - sample.messages[sample.messages.length - 1].offsetMs);

        await prisma.conversation.create({
            data: {
                id: cId,
                type: ConversationType.DIRECT,
                status: ConversationStatus.ACTIVE,
                customerUserId: sample.customerUserId,
                providerUserId: sample.providerUserId,
                createdByUserId: sample.customerUserId,
                createdAt: new Date(now.getTime() - sample.messages[0].offsetMs),
                lastMessageAt,
                members: {
                    create: [
                        {
                            userId: sample.customerUserId,
                            role: ConversationMemberRole.CUSTOMER,
                            lastReadAt: new Date(now.getTime() - sample.customerLastReadOffsetMs),
                        },
                        {
                            userId: sample.providerUserId,
                            role: ConversationMemberRole.PROVIDER,
                            lastReadAt: new Date(now.getTime() - sample.providerLastReadOffsetMs),
                        },
                    ],
                },
            },
        });
        seededConversationsCount++;

        for (const msg of sample.messages) {
            const mId = chatMessageId(msgSeq++);
            const createdAt = new Date(now.getTime() - msg.offsetMs);
            await prisma.chatMessage.create({
                data: {
                    id: mId,
                    conversationId: cId,
                    senderId: msg.senderId,
                    body: msg.body,
                    isSystem: false,
                    createdAt,
                    ...(msg.attachmentUrl
                        ? {
                              attachments: {
                                  create: {
                                      id: chatAttachmentId(attSeq++),
                                      type: ChatAttachmentType.IMAGE,
                                      url: msg.attachmentUrl,
                                      createdAt,
                                  },
                              },
                          }
                        : {}),
                },
            });
            seededMessagesCount++;
        }
    }

    // Gắn hội thoại tranh chấp (DISPUTE) cho các ViolationCase trọng tâm của AI Dispute Copilot:
    // - Case 31 (7700...0031): B2B REPORTED + APPROVED appeal, 35 tin nhắn (test get_older_dispute_messages), PII VN, ảnh/video Cloudinary, nhắc Điều 10 & Phụ lục A & công nợ
    // - Case 34 (7700...0034): REPORTED + APPROVED appeal (hợp đồng thiếu đơn giá -> maxPenaltyCap = null)
    // - Case 35 (7700...0035): REPORTED + APPROVED appeal (đã có sẵn READY_FOR_REVIEW Dossier)
    // - Case 37 (7700...0037): RESOLVED + APPROVED appeal (đã chốt HUMAN_ACCEPTED)
    // Lưu ý: KHÔNG tạo Conversation cho Case 33 (7700...0033) để test nhánh fallback khi chưa có Conversation.
    const parsedCloudFromUrl = (process.env.CLOUDINARY_URL || "").match(/@([a-zA-Z0-9_-]+)(?:\/|$)/)?.[1];
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME || parsedCloudFromUrl || "servicehub-demo";
    const aiPriorityCaseIds = new Set([
        "77000000-0000-4000-8000-000000000031",
        "77000000-0000-4000-8000-000000000034",
        "77000000-0000-4000-8000-000000000035",
        "77000000-0000-4000-8000-000000000037",
    ]);
    const approvedCases = allCases.filter((vc) => vc.appeals.length > 0);
    const priorityTargets = approvedCases.filter((vc) => aiPriorityCaseIds.has(vc.id));
    const fallbackDisputeTargets = approvedCases
        .filter((vc) => !aiPriorityCaseIds.has(vc.id))
        .slice(0, 2);
    const disputeTargets = [...priorityTargets, ...fallbackDisputeTargets];
    if (disputeTargets.length === 0 && allCases.length > 0) {
        disputeTargets.push(allCases[0]);
    }

    for (const vc of disputeTargets) {
        const custUid = vc.contract.customerId;
        const provUid = providerIdentityMap.get(vc.providerId) || primaryProviderUser;
        if (custUid === provUid) continue;

        const cId = conversationId(convSeq++);
        const isClosed = vc.status === "RESOLVED" || vc.status === "CANCELLED";
        const disputeStatus = isClosed ? ConversationStatus.RESOLVED : ConversationStatus.ACTIVE;
        const isCase31 = vc.id === "77000000-0000-4000-8000-000000000031";
        const tStart = new Date(now.getTime() - (isCase31 ? 48 : 4) * 3600000);
        const tLast = new Date(now.getTime() - 45 * 60000);

        const memberMap = new Map<string, ConversationMemberRole>([
            [custUid, ConversationMemberRole.CUSTOMER],
            [provUid, ConversationMemberRole.PROVIDER],
            [adminUser, ConversationMemberRole.ADMIN],
        ]);

        await prisma.conversation.create({
            data: {
                id: cId,
                type: ConversationType.DISPUTE,
                status: disputeStatus,
                title: isCase31
                    ? "Tranh chấp SLA 2h & công nợ B2B (Case #31)"
                    : vc.id === "77000000-0000-4000-8000-000000000035"
                      ? "Tranh chấp SLA & sơn tường (Case #35 - Ready AI)"
                      : vc.id === "77000000-0000-4000-8000-000000000034"
                        ? "Tranh chấp hợp đồng khung chưa đơn giá (Case #34)"
                        : "Nhóm xử lý tranh chấp vi phạm",
                violationCaseId: vc.id,
                createdByUserId: adminUser,
                createdAt: tStart,
                lastMessageAt: tLast,
                resolvedAt: isClosed ? tLast : null,
                members: {
                    create: [...memberMap.entries()].map(([uid, role]) => ({
                        userId: uid,
                        role,
                        lastReadAt: uid === adminUser ? tLast : new Date(now.getTime() - 2 * 3600000),
                    })),
                },
            },
        });
        seededConversationsCount++;

        const disputeMessages: Array<{
            senderId: string;
            body: string;
            isSystem: boolean;
            createdAt: Date;
            attachments?: Array<{ type: ChatAttachmentType; url: string }>;
        }> = isCase31
            ? [
                  {
                      senderId: adminUser,
                      body: "Hệ thống đã mở phòng hòa giải tranh chấp 3 bên cho hồ sơ B2B HD-AI-B2B-0202.",
                      isSystem: true,
                      createdAt: new Date(now.getTime() - 48 * 3600000),
                  },
                  {
                      senderId: custUid,
                      body: "Tôi là Nguyễn Văn An (nguyen van an, CCCD 079095012345, SĐT 0903123456). Tôi đã báo sự cố rò rỉ nước từ 08:00 sáng nhưng đến 13:30 kỹ thuật mới có mặt.",
                      isSystem: false,
                      createdAt: new Date(now.getTime() - 46 * 3600000),
                      attachments: [
                          {
                              type: ChatAttachmentType.IMAGE,
                              url: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000011/chat-31-old-1.jpg`,
                          },
                      ],
                  },
                  {
                      senderId: provUid,
                      body: "Phía Quản lý Vinhomes Central Park (SĐT 0918000001, STK: 190012345678) tiếp nhận phản ánh nhưng thời điểm đó hệ thống điện nước tầng 4 đang bảo trì chung.",
                      isSystem: false,
                      createdAt: new Date(now.getTime() - 44 * 3600000),
                  },
                  {
                      senderId: custUid,
                      body: "Đề nghị Admin kiểm tra lại các điều khoản phạt và mức bồi thường trong Điều 10 và Phụ lục A của hợp đồng.",
                      isSystem: false,
                      createdAt: new Date(now.getTime() - 42 * 3600000),
                  },
                  {
                      senderId: provUid,
                      body: "Ngoài ra phía khách thuê còn 01 hóa đơn quá hạn INV-AI-B2B-OVERDUE-202 chưa thanh toán trên hệ thống Billing.",
                      isSystem: false,
                      createdAt: new Date(now.getTime() - 40 * 3600000),
                  },
                  ...Array.from({ length: 28 }, (_, idx) => ({
                      senderId: idx % 2 === 0 ? custUid : provUid,
                      body:
                          idx === 27
                              ? "Hai bên thống nhất gửi đầy đủ ảnh hiện trường và nhờ Admin đối chiếu Điều 5 Khoản 2, Điều 10, Phụ lục A cùng công nợ hóa đơn quá hạn."
                              : `Trao đổi bổ sung lần ${idx + 1}: hai bên đang rà soát biên bản kiểm tra hiện trường và thời gian xử lý sự cố phòng 402.`,
                      isSystem: false,
                      createdAt: new Date(now.getTime() - (38 - idx) * 3600000),
                      ...(idx === 25
                          ? {
                                attachments: [
                                    {
                                        type: ChatAttachmentType.IMAGE,
                                        url: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000012/chat-31-new-2.jpg`,
                                    },
                                    {
                                        type: ChatAttachmentType.VIDEO,
                                        url: `https://res.cloudinary.com/${cloudName}/video/upload/v1700000013/chat-31-video.mp4`,
                                    },
                                ],
                            }
                          : idx === 26
                            ? {
                                  attachments: [
                                      {
                                          type: ChatAttachmentType.IMAGE,
                                          url: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000014/chat-31-new-3.jpg`,
                                      },
                                  ],
                              }
                            : {}),
                  })),
                  {
                      senderId: custUid,
                      body: "Khách hàng yêu cầu phạt/bồi thường 2.000.000 VNĐ cho thời gian chậm trễ 3.5 giờ theo Điều 5 Khoản 2.",
                      isSystem: false,
                      createdAt: new Date(now.getTime() - 2 * 3600000),
                  },
                  {
                      senderId: adminUser,
                      body: "Admin đã ghi nhận đầy đủ chứng cứ của hai bên và chuẩn bị chạy phân tích AI hỗ trợ thẩm định.",
                      isSystem: false,
                      createdAt: tLast,
                  },
              ]
            : [
                  {
                      senderId: adminUser,
                      body: "Khách hàng và Nhà cung cấp đã tham gia vào cuộc trò chuyện tranh chấp.",
                      isSystem: true,
                      createdAt: tStart,
                  },
                  {
                      senderId: vc.reportedBy === custUid ? custUid : provUid,
                      body: "Đề nghị Admin xem xét lại biên bản sự việc và chứng cứ đã đính kèm trong hồ sơ vi phạm.",
                      isSystem: false,
                      createdAt: new Date(now.getTime() - 2 * 3600000),
                  },
                  {
                      senderId: adminUser,
                      body: isClosed
                          ? "Admin đã ghi nhận giải trình của hai bên và chốt phương án xử lý tranh chấp."
                          : "Admin đã mở phiên đối chất. Hai bên vui lòng cung cấp thêm chứng cứ tại đây trước khi chốt quyết định.",
                      isSystem: false,
                      createdAt: tLast,
                  },
              ];

        for (const msg of disputeMessages) {
            await prisma.chatMessage.create({
                data: {
                    id: chatMessageId(msgSeq++),
                    conversationId: cId,
                    senderId: msg.senderId,
                    body: msg.body,
                    isSystem: msg.isSystem,
                    createdAt: msg.createdAt,
                    ...(msg.attachments?.length
                        ? {
                              attachments: {
                                  create: msg.attachments.map((att) => ({
                                      id: chatAttachmentId(attSeq++),
                                      type: att.type,
                                      url: att.url,
                                      createdAt: msg.createdAt,
                                  })),
                              },
                          }
                        : {}),
                },
            });
            seededMessagesCount++;
        }
    }

    console.log(`✅ Seed Notification Service thành công:`);
    console.log(`   - ${templatesData.length} Mẫu thông báo hệ thống.`);
    console.log(`   - ${notificationInserts.length} Thông báo thực tế (bao gồm Compliance, Integrity Tamper, Metering Spike & Broadcast).`);
    console.log(`   - ${seededConversationsCount} Hội thoại mẫu (DIRECT + DISPUTE) với ${seededMessagesCount} tin nhắn.`);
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