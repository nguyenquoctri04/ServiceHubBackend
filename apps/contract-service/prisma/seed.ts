import { PrismaClient } from "@prisma/client-contract";
import * as crypto from "crypto";

const prisma = new PrismaClient();
const now = new Date();

// Cross-service UUID generators (Đồng bộ chuẩn 100% với identity, catalog, billing, notification, audit)
const userId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const providerId = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const serviceId = (n: number) => `61000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const priceId = (n: number) => `62000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const roomId = (n: number) => `6b000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const contract = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const periodId = (n: number) => `71000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contractService = (n: number) => `72000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const fileId = (n: number) => `73000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const termId = (n: number) => `74000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contractTermId = (n: number) => `75000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const violationRuleId = (n: number) => `76000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const violationCaseId = (n: number) => `77000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const evidenceId = (n: number) => `78000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const actionId = (n: number) => `79000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const restrictionId = (n: number) => `7a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const appealId = (n: number) => `7b000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contractTemplateId = (n: number) => `7c000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const templateVariableId = (n: number) => `7d000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const triggerDefinitionId = (n: number) => `7e000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const triggerVersionId = (n: number) => `7f000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const clauseDefinitionId = (n: number) => `80000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const clauseVersionId = (n: number) => `81000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contractRevisionId = (n: number) => `82000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const triggerExecutionId = (n: number) => `83000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const legalHoldId = (n: number) => `84000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const documentVectorId = (n: number) => `85000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const renewalRequestId = (n: number) => `86000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const normalizeViSeed = (text: string) =>
    text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase()
        .trim();

// Helper tạo mã hash SHA-256 thật cho hợp đồng
const sha256 = (str: string) => crypto.createHash("sha256").update(str).digest("hex");

// 12 Điều khoản hợp đồng chuẩn quy phạm pháp luật Việt Nam hiện hành (Bộ luật Dân sự 2015, Luật Nhà ở 2023, Luật KDBĐS 2023, Luật GDĐT 2023, NĐ 96/2024/NĐ-CP)
const activeTerms = [
    "Điều 1 (Căn cứ pháp lý xác lập): Căn cứ Bộ luật Dân sự số 91/2015/QH13; Luật Nhà ở số 27/2023/QH15; Luật Kinh doanh bất động sản số 29/2023/QH15; Luật Thương mại số 36/2005/QH11; Luật Giao dịch điện tử số 20/2023/QH15; Luật Bảo vệ quyền lợi người tiêu dùng số 19/2023/QH15; Nghị định số 96/2024/NĐ-CP và Nghị định số 13/2023/NĐ-CP.",
    "Điều 2 (Mục đích thuê và sử dụng tài sản): Căn cứ Điều 160, 161 Luật Nhà ở 2023 và Điều 472, 473 Bộ luật Dân sự 2015. Bên Thuê cam kết sử dụng mặt bằng/phòng ở đúng công năng để ở và sinh hoạt hợp pháp; tuyệt đối không chuyển đổi mục đích kinh doanh trái phép hoặc tàng trữ vũ khí, chất cháy nổ và chất cấm.",
    "Điều 3 (Giá thuê và phương thức thanh toán): Căn cứ Điều 481 Bộ luật Dân sự 2015 và Điều 47 Luật Kinh doanh bất động sản 2023. Giá thuê cố định trong suốt thời hạn hiệu lực hợp đồng. Tiền thuê được thanh toán định kỳ hàng tháng từ ngày 01 đến ngày 05 của kỳ thanh toán qua cổng thanh toán số ServiceHub bằng hình thức chuyển khoản VietQR hoặc thẻ ngân hàng.",
    "Điều 4 (Tiền đặt cọc bảo đảm thực hiện hợp đồng): Căn cứ Điều 328 Bộ luật Dân sự 2015. Bên Thuê thanh toán tiền đặt cọc tương đương 01 đến 02 tháng tiền thuê để bảo đảm thực hiện hợp đồng. Tiền cọc được hoàn trả đầy đủ trong thời hạn tối đa 15 ngày làm việc sau khi hai bên thanh lý hợp đồng và bàn giao hiện trạng tài sản nguyên vẹn.",
    "Điều 5 (Bàn giao, nghiệm thu và bảo quản tài sản): Căn cứ Điều 474, 477, 479 Bộ luật Dân sự 2015. Bên Cho Thuê bàn giao tài sản đúng tình trạng cam kết kèm Biên bản kiểm kê trang thiết bị. Bên Thuê có nghĩa vụ giữ gìn, bảo quản tài sản chung và riêng; không tự ý sửa chữa, khoan đục, thay đổi màu sơn hoặc kết cấu phòng khi chưa có văn bản đồng ý của Bên Cho Thuê; chịu trách nhiệm bồi thường các hư hại kỹ thuật do lỗi chủ quan của mình gây ra.",
    "Điều 6 (Quyền và nghĩa vụ của Bên Cho Thuê): Căn cứ Điều 161 Luật Nhà ở 2023 và Điều 476, 477 Bộ luật Dân sự 2015. Bảo đảm quyền sử dụng riêng tư, hợp pháp cho Bên Thuê; kịp thời sửa chữa các hư hỏng kết cấu lớn; không tự ý xâm phạm nơi ở khi chưa có sự đồng ý của Bên Thuê (trừ trường hợp khẩn cấp PCCC, cứu hộ hoặc thiên tai).",
    "Điều 7 (Quyền và nghĩa vụ Bên Thuê & Trật tự an toàn PCCC): Căn cứ Điều 161 Luật Nhà ở 2023, Luật Phòng cháy và chữa cháy, và Điểm a Khoản 1 Điều 8 Nghị định số 144/2021/NĐ-CP. Chấp hành nghiêm chỉnh nội quy an toàn PCCC, không gây tiếng ồn lớn sau 22h00 đêm ảnh hưởng trật tự công cộng khu dân cư, cung cấp thông tin cư trú hợp pháp theo Luật Cư trú 2020.",
    "Điều 8 (Bảo vệ dữ liệu cá nhân theo Nghị định 13/2023/NĐ-CP): Các bên cam kết bảo mật tuyệt đối thông tin định danh cá nhân (CCCD, SĐT, tài khoản); Bên Cho Thuê và nền tảng ServiceHub chỉ xử lý dữ liệu phục vụ trực tiếp việc thực hiện hợp đồng, không chia sẻ cho bên thứ ba khi chưa có sự đồng ý của chủ thể dữ liệu.",
    "Điều 9 (Sự kiện bất khả kháng theo Điều 156 Bộ luật Dân sự 2015): Khi xảy ra thiên tai, dịch bệnh, hỏa hoạn khách quan hoặc quyết định cưỡng chế hành chính của cơ quan Nhà nước có thẩm quyền làm gián đoạn việc thực hiện hợp đồng, các bên được tạm hoãn nghĩa vụ và miễn trừ trách nhiệm bồi thường trong thời gian diễn ra sự kiện.",
    "Điều 10 (Đơn phương chấm dứt và Trần phạt vi phạm theo Luật Thương mại): Căn cứ Điều 428 BLDS 2015, Điều 162 Luật Nhà ở 2023, Điều 301 Luật Thương mại 2005 và Điều 25 Luật Bảo vệ quyền lợi người tiêu dùng 2023. Bên muốn chấm dứt trước hạn phải báo trước bằng văn bản ít nhất 30 ngày. Mức phạt vi phạm do hai bên thỏa thuận nhưng không vượt quá 8% giá trị phần nghĩa vụ bị vi phạm.",
    "Điều 11 (Cơ chế khắc phục vi phạm Cure Period và Giải quyết tranh chấp): Trước khi áp dụng biện pháp chế tài, bên vi phạm được hưởng thời hạn khắc phục (Cure Period) là 10 ngày kể từ khi nhận thông báo. Mọi bất đồng trước hết giải quyết qua thương lượng trên Diễn đàn hòa giải ServiceHub; trường hợp hòa giải bất thành sẽ do Tòa án nhân dân có thẩm quyền phân xử.",
    "Điều 12 (Giá trị pháp lý của Hợp đồng điện tử): Căn cứ Điều 9, 10, 12, 13 Luật Giao dịch điện tử số 20/2023/QH15. Hợp đồng này được xác lập dưới dạng thông điệp dữ liệu điện tử, có chữ ký số xác thực và mã băm SHA-256 toàn vẹn bất biến, có giá trị pháp lý và giá trị chứng cứ tương đương văn bản gốc bằng giấy."
];

// Biến mẫu hợp đồng
const templateVariables = [
    ["provider_name", "Tên Nhà Cung Cấp / Cho Thuê", "Bên Cung Cấp"],
    ["provider_tax_code", "Mã số thuế / Số ĐKKD", "Bên Cung Cấp"],
    ["provider_address", "Địa chỉ trụ sở Bên Cho Thuê", "Bên Cung Cấp"],
    ["provider_representative", "Người đại diện theo pháp luật", "Bên Cung Cấp"],
    ["customer_name", "Họ và tên Khách Hàng", "Bên Sử Dụng"],
    ["customer_cccd", "Số CCCD gắn chíp / Hộ chiếu", "Bên Sử Dụng"],
    ["customer_phone", "Số điện thoại liên hệ", "Bên Sử Dụng"],
    ["customer_address", "Địa chỉ thường trú", "Bên Sử Dụng"],
    ["property_name", "Tên Bất động sản / Tòa nhà", "Thông Tin Dịch Vụ"],
    ["room_number", "Số phòng / Mã căn hộ", "Thông Tin Dịch Vụ"],
    ["start_date", "Ngày bắt đầu hiệu lực", "Thời Hạn"],
    ["end_date", "Ngày kết thúc hợp đồng", "Thời Hạn"],
    ["monthly_amount", "Số tiền thanh toán mỗi kỳ", "Tài Chính"],
    ["deposit_amount", "Số tiền bảo đảm (Tiền cọc)", "Tài Chính"],
];

// 20 Mẫu hợp đồng chuẩn hệ thống theo quy hoạch định hướng và quy phạm pháp luật Việt Nam hiện hành
const contractTemplates = [
    {
        id: contractTemplateId(1),
        providerId: null,
        name: "Hợp đồng thuê nhà ở & căn hộ lưu trú (Mẫu số 04 - Nghị định 96/2024/NĐ-CP & Luật Nhà ở 2023)",
        description: "Mẫu hợp đồng thuê nhà ở tiêu chuẩn bắt buộc theo Mẫu số 04 Phụ lục Nghị định 96/2024/NĐ-CP, tích hợp đầy đủ điều khoản bảo vệ người tiêu dùng, cơ chế Cure Period và chữ ký số Luật Giao dịch điện tử 2023.",
        content: {
            templateCode: "VN-01",
            documentTitle: "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\nĐộc lập - Tự do - Hạnh phúc\n--------o0o--------\n\nHỢP ĐỒNG THUÊ NHÀ Ở VÀ CĂN HỘ LƯU TRÚ\n(Ban hành căn cứ Luật Nhà ở 2023 và Mẫu số 04 - Nghị định số 96/2024/NĐ-CP)",
            sections: [
                {
                    title: "CĂN CỨ PHÁP LÝ XÁC LẬP",
                    content: "- Căn cứ Bộ luật Dân sự số 91/2015/QH13 ngày 24/11/2015;\n- Căn cứ Luật Nhà ở số 27/2023/QH15 ngày 27/11/2023 có hiệu lực từ ngày 01/08/2024;\n- Căn cứ Luật Kinh doanh bất động sản số 29/2023/QH15 ngày 28/11/2023 có hiệu lực từ ngày 01/08/2024;\n- Căn cứ Luật Giao dịch điện tử số 20/2023/QH15 ngày 22/06/2023;\n- Căn cứ Luật Thương mại số 36/2005/QH11 ngày 14/06/2005;\n- Căn cứ Luật Bảo vệ quyền lợi người tiêu dùng số 19/2023/QH15 ngày 20/06/2023;\n- Căn cứ Nghị định số 96/2024/NĐ-CP ngày 24/07/2024 của Chính phủ;\n- Căn cứ Nghị định số 13/2023/NĐ-CP ngày 17/04/2023 của Chính phủ về Bảo vệ dữ liệu cá nhân."
                },
                {
                    title: "BÊN CHO THUÊ (BÊN A)",
                    content: "Tên tổ chức/cá nhân: {{provider_name}}\nMã số doanh nghiệp/Mã số thuế: {{provider_tax_code}}\nĐịa chỉ trụ sở chính: {{provider_address}}\nNgười đại diện theo pháp luật: {{provider_representative}}"
                },
                {
                    title: "BÊN THUÊ (BÊN B)",
                    content: "Họ và tên: {{customer_name}}\nSố định danh cá nhân (CCCD): {{customer_cccd}}\nSố điện thoại liên hệ: {{customer_phone}}\nĐịa chỉ thường trú: {{customer_address}}"
                },
                {
                    title: "ĐIỀU 1. ĐỐI TƯỢNG VÀ HIỆN TRẠNG NHÀ Ở CHO THUÊ (Điều 161 Luật Nhà ở 2023)",
                    content: "1. Bên A đồng ý cho thuê và Bên B đồng ý thuê căn hộ/phòng ở số {{room_number}} tại Tòa nhà/Bất động sản {{property_name}}.\n2. Mục đích thuê: Dùng để ở và sinh hoạt cá nhân hợp pháp của Bên B. Bên B không được sử dụng vào mục đích kinh doanh trái phép, không tàng trữ chất cấm, vật liệu dễ cháy nổ.\n3. Hiện trạng tài sản bàn giao: Kèm Biên bản kiểm kê trang thiết bị kỹ thuật (máy lạnh, bình nóng lạnh, công tơ điện nước) được xác nhận khi bàn giao."
                },
                {
                    title: "ĐIỀU 2. THỜI HẠN THUÊ VÀ THỜI ĐIỂM BÀN GIAO",
                    content: "1. Thời hạn thuê bắt đầu từ ngày {{start_date}} đến hết ngày {{end_date}}.\n2. Thời điểm bàn giao thực tế: Ngày {{start_date}}. Bên B có thời hạn 48 giờ kể từ thời điểm nhận bàn giao để kiểm tra hiện trạng và gửi khiếu nại (nếu có) qua ứng dụng ServiceHub."
                },
                {
                    title: "ĐIỀU 3. GIÁ THUÊ, TIỀN ĐẶT CỌC VÀ PHƯƠNG THỨC THANH TOÁN (Điều 328, 481 BLDS 2015 & Điều 47 Luật KDBĐS 2023)",
                    content: "1. Giá thuê nhà ở: {{monthly_amount}} VNĐ/tháng. Đơn giá này cố định trong suốt thời hạn hợp đồng.\n2. Tiền đặt cọc bảo đảm: {{deposit_amount}} VNĐ. Tiền cọc được hoàn trả trong vòng 15 ngày sau khi thanh lý hợp đồng và bàn giao nguyên vẹn hiện trạng.\n3. Kỳ thanh toán: Hàng tháng từ ngày 01 đến ngày 05 qua cổng thanh toán ServiceHub (chuyển khoản VietQR/Ngân hàng)."
                },
                {
                    title: "ĐIỀU 4. QUYỀN VÀ NGHĨA VỤ CỦA CÁC BÊN (Điều 476, 477, 479 BLDS 2015 & Luật Nhà ở 2023)",
                    content: "1. Bên A bảo đảm quyền sử dụng riêng tư, an toàn cho Bên B; kịp thời bảo trì, sửa chữa các hư hỏng kết cấu lớn không do lỗi của Bên B.\n2. Bên B có nghĩa vụ thanh toán đúng hạn, giữ gìn tài sản chung và riêng, tuân thủ nghiêm ngặt quy định PCCC và giữ gìn trật tự sau 22h00 đêm theo Nghị định 144/2021/NĐ-CP.\n3. Bên B cung cấp thông tin cư trú để Bên A khai báo tạm trú theo quy định của Luật Cư trú 2020."
                },
                {
                    title: "ĐIỀU 5. ĐƠN PHƯƠNG CHẤM DỨT, THỜI HẠN KHẮC PHỤC (CURE PERIOD) VÀ TRẦN PHẠT VI PHẠM (Điều 301 Luật Thương mại 2005)",
                    content: "1. Bên muốn chấm dứt hợp đồng trước hạn phải thông báo bằng văn bản hoặc thông báo trên hệ thống ServiceHub trước ít nhất 30 ngày.\n2. Thời hạn khắc phục (Cure Period): Khi phát sinh vi phạm nghĩa vụ tài chính hoặc nội quy, hệ thống cấp thời hạn 10 ngày để khắc phục trước khi chuyển Hội đồng chế tài phê duyệt.\n3. Mức phạt vi phạm: Căn cứ Điều 301 Luật Thương mại 2005 và Điều 25 Luật Bảo vệ quyền lợi người tiêu dùng 2023, tổng mức phạt vi phạm không được vượt quá 8% giá trị phần nghĩa vụ hợp đồng bị vi phạm."
                },
                {
                    title: "ĐIỀU 6. BẢO VỆ DỮ LIỆU CÁ NHÂN VÀ GIÁ TRỊ PHÁP LÝ HỢP ĐỒNG ĐIỆN TỬ (NĐ 13/2023/NĐ-CP & Luật GDĐT 2023)",
                    content: "1. Thông tin cá nhân của các bên được bảo mật tuyệt đối theo Nghị định số 13/2023/NĐ-CP, chỉ xử lý phục vụ trực tiếp cho việc quản lý hợp đồng.\n2. Hợp đồng này được lập dưới dạng thông điệp dữ liệu điện tử, có chữ ký số xác thực và mã băm SHA-256 toàn vẹn theo Điều 9, 10, 12, 13 Luật Giao dịch điện tử số 20/2023/QH15, có giá trị pháp lý tương đương bản gốc bằng văn bản giấy."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(2),
        providerId: null,
        name: "Hợp đồng dịch vụ điện sinh hoạt phụ trợ (Luật Điện lực 2024 & Biểu giá bán lẻ điện)",
        description: "Hợp đồng cung cấp dịch vụ điện sinh hoạt phụ trợ đo đếm theo chỉ số công tơ kỹ thuật số, áp giá theo quy định cơ quan quản lý Nhà nước.",
        content: {
            templateCode: "VN-02",
            documentTitle: "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\nĐộc lập - Tự do - Hạnh phúc\n--------o0o--------\n\nHỢP ĐỒNG DỊCH VỤ ĐIỆN SINH HOẠT PHỤ TRỢ\n(Căn cứ Luật Điện lực số 61/2024/QH15 và Biểu giá bán lẻ điện Bộ Công Thương)",
            sections: [
                {
                    title: "CĂN CỨ PHÁP LÝ",
                    content: "- Căn cứ Bộ luật Dân sự số 91/2015/QH13;\n- Căn cứ Luật Điện lực số 61/2024/QH15;\n- Căn cứ Biểu giá bán lẻ điện sinh hoạt ban hành theo Quyết định của Bộ Công Thương."
                },
                {
                    title: "ĐƠN VỊ CUNG CẤP & ĐỊA ĐIỂM SỬ DỤNG",
                    content: "Đơn vị cung cấp: {{provider_name}} (MST: {{provider_tax_code}})\nKhách hàng: {{customer_name}} (CCCD: {{customer_cccd}})\nĐịa điểm sử dụng: Phòng/Căn hộ {{room_number}}, {{property_name}}"
                },
                {
                    title: "ĐIỀU 1. PHƯƠNG THỨC ĐO ĐẾM VÀ ĐƠN GIÁ ĐIỆN",
                    content: "1. Điện năng tiêu thụ được ghi nhận chính xác qua công tơ kỹ thuật số định kỳ từ ngày 25 đến 28 hàng tháng kèm hình ảnh chỉ số.\n2. Đơn giá điện áp dụng: 3.800 VNĐ/kWh (hoặc biểu giá bậc thang niêm yết công khai trên ServiceHub)."
                },
                {
                    title: "ĐIỀU 2. CAM KẾT AN TOÀN VÀ TRÁCH NHIỆM CẤP ĐIỆN",
                    content: "Bên Cung cấp bảo đảm nguồn điện an toàn, liên tục; tuyệt đối không tự ý cắt điện trái pháp luật khi chưa hoàn tất quy trình thông báo nhắc nợ theo Điều 477 BLDS 2015."
                }
            ],
            requiresSignature: false,
        },
    },
    {
        id: contractTemplateId(3),
        providerId: null,
        name: "Hợp đồng dịch vụ nước sinh hoạt phụ trợ (Nghị định 117/2007/NĐ-CP & BLDS 2015)",
        description: "Hợp đồng cung cấp nước sạch sinh hoạt phụ trợ đo đếm qua đồng hồ nước chuyên dụng, bảo đảm tiêu chuẩn vệ sinh nước sinh hoạt QCVN.",
        content: {
            templateCode: "VN-03",
            documentTitle: "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\nĐộc lập - Tự do - Hạnh phúc\n--------o0o--------\n\nHỢP ĐỒNG CUNG CẤP NƯỚC SINH HOẠT PHỤ TRỢ\n(Căn cứ Nghị định số 117/2007/NĐ-CP về sản xuất, cung cấp và tiêu thụ nước sạch)",
            sections: [
                {
                    title: "CĂN CỨ PHÁP LÝ",
                    content: "- Căn cứ Bộ luật Dân sự số 91/2015/QH13;\n- Căn cứ Nghị định số 117/2007/NĐ-CP ngày 11/07/2007 của Chính phủ về sản xuất, cung cấp và tiêu thụ nước sạch;\n- Căn cứ Quy chuẩn kỹ thuật quốc gia về chất lượng nước sinh hoạt QCVN 01-1:2018/BYT."
                },
                {
                    title: "ĐIỀU 1. ĐO ĐẾM VÀ ĐƠN GIÁ NƯỚC SẠCH",
                    content: "1. Lượng nước tiêu thụ đo bằng mét khối (m³) qua đồng hồ nước có kiểm định chất lượng.\n2. Đơn giá nước sạch: 22.000 VNĐ/m³ niêm yết minh bạch trên hóa đơn định kỳ."
                },
                {
                    title: "ĐIỀU 2. BẢO TRÌ ĐƯỜNG ỐNG VÀ XỬ LÝ RÒ RỈ",
                    content: "Bên Cung cấp có trách nhiệm kiểm tra áp lực nước định kỳ và bảo trì van chặn, đồng hồ đo nước; kịp thời hỗ trợ kiểm tra khi phát hiện chỉ số nước tăng đột biến."
                }
            ],
            requiresSignature: false,
        },
    },
    {
        id: contractTemplateId(4),
        providerId: null,
        name: "Hợp đồng dịch vụ vệ sinh nhà ở & phòng (Bộ luật Dân sự 2015)",
        description: "Hợp đồng chuẩn cho dịch vụ dọn dẹp nhà cửa, tổng vệ sinh sau xây dựng, vệ sinh sofa nệm rèm và homestay.",
        content: {
            templateCode: "VN-04",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ VỆ SINH NHÀ Ở VÀ CĂN HỘ\n(Căn cứ Bộ luật Dân sự số 91/2015/QH13 và Luật Thương mại 2005)",
            sections: [
                {
                    title: "ĐIỀU 1. NỘI DUNG CÔNG VIỆC VÀ TIÊU CHUẨN VỆ SINH",
                    content: "Bên Cung cấp thực hiện quy trình dọn dẹp, hút bụi, lau kính và khử mùi bằng hóa chất chuyên dụng an toàn sinh học theo đúng mô tả gói dịch vụ."
                },
                {
                    title: "ĐIỀU 2. NGHIỆM THU VÀ BẢO ĐẢM TÀI SẢN",
                    content: "Khách hàng nghiệm thu trực tiếp hoặc trong vòng 24h. Bên Cung cấp chịu trách nhiệm bồi thường 100% nếu nhân viên làm rơi vỡ, hư hỏng tài sản trong quá trình dọn dẹp."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(5),
        providerId: null,
        name: "Hợp đồng giúp việc gia đình theo giờ (Bộ luật Lao động 2019)",
        description: "Hợp đồng cung cấp nhân viên giúp việc gia đình theo giờ hoặc theo tháng, bảo đảm lý lịch tư pháp và an toàn tài sản.",
        content: {
            templateCode: "VN-05",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ GIÚP VIỆC GIA ĐÌNH\n(Căn cứ Điều 161, 162 Bộ luật Lao động số 45/2019/QH14)",
            sections: [
                {
                    title: "ĐIỀU 1. PHẠM VI CÔNG VIỆC GIÚP VIỆC GIA ĐÌNH",
                    content: "Nhân viên giúp việc thực hiện các công việc: Lau chùi phòng ốc, nấu nướng bữa ăn gia đình, ủi quần áo và chăm sóc không gian sống theo khung giờ thỏa thuận."
                },
                {
                    title: "ĐIỀU 2. CAM KẾT BẢO MẬT VÀ TRÁCH NHIỆM TÀI SẢN",
                    content: "Bên Cung ứng cam kết nhân viên có lý lịch trong sạch, bảo mật thông tin đời tư khách hàng và chịu trách nhiệm liên đới về an toàn tài sản của gia chủ."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(6),
        providerId: null,
        name: "Hợp đồng dịch vụ giặt ủi & giặt sấy (Luật Thương mại 2005)",
        description: "Hợp đồng cung ứng dịch vụ giặt sấy lấy liền, giặt khô cao cấp và bảo hiểm bồi thường hư hỏng sợi vải.",
        content: {
            templateCode: "VN-06",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ GIẶT ỦI VÀ GIẶT SẤY CAO CẤP\n(Căn cứ Luật Thương mại số 36/2005/QH11 về Gia công và Dịch vụ)",
            sections: [
                {
                    title: "ĐIỀU 1. QUY TRÌNH TIẾP NHẬN VÀ PHÂN LOẠI",
                    content: "Nhân viên kiểm tra tình trạng sợi vải, khuy cúc và vết ố trước khi giặt. Áp dụng quy trình giặt hấp chuyên biệt đối với vest, đầm dạ hội và lụa tơ tằm."
                },
                {
                    title: "ĐIỀU 2. GIỚI HẠN BỒI THƯỜNG THẤT LẠC HOẶC HƯ HỎNG",
                    content: "Trường hợp làm thất lạc hoặc hỏng vải do lỗi kỹ thuật giặt sấy, Bên Cung cấp bồi thường theo giá trị khấu hao thực tế (tối đa gấp 10 lần phí dịch vụ món đồ đó)."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(7),
        providerId: null,
        name: "Hợp đồng sửa chữa hệ thống điện dân dụng (TCVN & BLDS 2015)",
        description: "Hợp đồng thợ điện xử lý chập cháy, thay thiết bị CB, lắp quạt đèn theo quy chuẩn an toàn điện lực.",
        content: {
            templateCode: "VN-07",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ SỬA CHỮA ĐIỆN DÂN DỤNG\n(Căn cứ Bộ luật Dân sự 2015 và Tiêu chuẩn an toàn điện TCVN)",
            sections: [
                {
                    title: "ĐIỀU 1. KHẢO SÁT VÀ BÁO GIÁ LINH KIỆN",
                    content: "Thợ kỹ thuật kiểm tra hiện trường, giải thích nguyên nhân chập cháy và lập báo giá linh kiện phát sinh trước khi tiến hành thi công."
                },
                {
                    title: "ĐIỀU 2. BẢO HÀNH KỸ THUẬT MỐI NỐI VÀ THIẾT BỊ",
                    content: "Bảo hành 03 tháng đối với các mối nối dây điện và bảo hành chính hãng theo tem nhà sản xuất đối với thiết bị aptomat, công tắc mới thay thế."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(8),
        providerId: null,
        name: "Hợp đồng sửa chữa đường cấp thoát nước (QCVN & BLDS 2015)",
        description: "Hợp đồng thông tắc lavabo bồn cầu, sửa rò rỉ đường ống nước, bảo dưỡng máy lọc nước RO.",
        content: {
            templateCode: "VN-08",
            documentTitle: "HỢP ĐỒNG SỬA CHỮA HỆ THỐNG CẤP THOÁT NƯỚC\n(Căn cứ Bộ luật Dân sự 2015 và Quy chuẩn kỹ thuật QCVN)",
            sections: [
                {
                    title: "ĐIỀU 1. PHƯƠNG PHÁP THÔNG TẮC KHÔNG ĐỤC PHÁ",
                    content: "Sử dụng máy thông tắc lò xo công nghiệp hoặc máy áp lực cao, cam kết không gây nứt vỡ đường ống và bảo đảm vệ sinh môi trường sau khi xử lý."
                },
                {
                    title: "ĐIỀU 2. CAM KẾT NGHIỆM THU THOÁT NƯỚC",
                    content: "Khách hàng nghiệm thu bằng cách xả nước đầy bồn và kiểm tra tốc độ thoát nước. Cam kết hỗ trợ miễn phí trong 30 ngày nếu tắc nghẽn tái phát."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(9),
        providerId: null,
        name: "Hợp đồng bảo dưỡng & sửa chữa máy lạnh (Tiêu chuẩn điện lạnh & BLDS 2015)",
        description: "Hợp đồng vệ sinh máy lạnh, nạp gas R32/R410A, sửa chữa máy giặt và tủ lạnh gia đình.",
        content: {
            templateCode: "VN-09",
            documentTitle: "HỢP ĐỒNG BẢO DƯỠNG VÀ SỬA CHỮA ĐIỆN LẠNH\n(Căn cứ Bộ luật Dân sự 2015 và Luật Bảo vệ quyền lợi người tiêu dùng 2023)",
            sections: [
                {
                    title: "ĐIỀU 1. QUY TRÌNH BẢO DƯỠNG VÀ KIỂM TRA GAS",
                    content: "Quy trình vệ sinh dàn nóng dàn lạnh bằng máy bơm áp lực, hứng bạt chống vấy bẩn sàn nhà, đo áp suất gas bằng đồng hồ chuyên dụng trước và sau nạp."
                },
                {
                    title: "ĐIỀU 2. BẢO HÀNH CHẢY NƯỚC VÀ XÌ GAS",
                    content: "Cam kết bảo hành hiện tượng máy lạnh chảy nước và rò rỉ gas trong thời gian 03 tháng kể từ ngày hoàn tất nghiệm thu."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(10),
        providerId: null,
        name: "Hợp đồng cung cấp suất ăn văn phòng (Luật An toàn thực phẩm 2010)",
        description: "Hợp đồng cung cấp cơm trưa dinh dưỡng, suất ăn thực dưỡng và giao đồ ăn tận nơi bảo đảm vệ sinh ATTP.",
        content: {
            templateCode: "VN-10",
            documentTitle: "HỢP ĐỒNG CUNG CẤP SUẤT ĂN DINH DƯỠNG\n(Căn cứ Luật An toàn thực phẩm số 55/2010/QH12 và Nghị định 15/2018/NĐ-CP)",
            sections: [
                {
                    title: "ĐIỀU 1. TIÊU CHUẨN NGUỒN GỐC THỰC PHẨM VÀ LƯU MẪU",
                    content: "Nguồn nguyên liệu đạt chuẩn VietGAP/ISO 22000, có chứng nhận kiểm dịch thú y. Thực hiện quy trình lưu mẫu thức ăn 24 giờ theo quy định của Bộ Y tế."
                },
                {
                    title: "ĐIỀU 2. BẢO HIỂM TRÁCH NHIỆM VỆ SINH AN TOÀN THỰC PHẨM",
                    content: "Bên Cung cấp chịu hoàn toàn trách nhiệm pháp lý và chi phí y tế nếu xảy ra sự cố mất an toàn vệ sinh thực phẩm do thức ăn cung cấp."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(11),
        providerId: null,
        name: "Hợp đồng kiểm soát côn trùng & mối mọt (Thông tư Bộ Y tế & BLDS 2015)",
        description: "Hợp đồng phun xịt muỗi, diệt gián Đức sinh học, phòng chống mối mọt công trình bảo hành dài hạn.",
        content: {
            templateCode: "VN-11",
            documentTitle: "HỢP ĐỒNG KIỂM SOÁT CÔN TRÙNG VÀ MỐI MỌT\n(Căn cứ Thông tư Bộ Y tế về Hóa chất diệt khuẩn và Bộ luật Dân sự 2015)",
            sections: [
                {
                    title: "ĐIỀU 1. DANH MỤC HÓA CHẤT VÀ THỜI GIAN CÁCH LY",
                    content: "Sử dụng chế phẩm sinh học được Bộ Y tế cấp phép (Bayer/Basf), không để lại mùi nồng. Hướng dẫn khách hàng cách ly an toàn từ 1 đến 2 giờ sau phun."
                },
                {
                    title: "ĐIỀU 2. CHÍNH SÁCH BẢO HÀNH DIỆT CÔN TRÙNG",
                    content: "Bảo hành 03 tháng đối với muỗi và gián Đức; bảo hành 12 tháng đối với mối mọt công trình. Phun dặm lại miễn phí nếu phát hiện côn trùng tái phát."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(12),
        providerId: null,
        name: "Hợp đồng dịch vụ mở khóa cửa khẩn cấp (Nghị định 96/2016/NĐ-CP)",
        description: "Hợp đồng mở khóa cửa nhà 24/7, thay lắp khóa vân tay thông minh kèm quy trình xác minh danh tính an ninh nghiêm ngặt.",
        content: {
            templateCode: "VN-12",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ MỞ KHÓA VÀ THAY KHÓA AN NINH\n(Căn cứ Nghị định 96/2016/NĐ-CP về Ngành nghề kinh doanh có điều kiện an ninh)",
            sections: [
                {
                    title: "ĐIỀU 1. QUY TRÌNH XÁC MINH DANH TÍNH CHỦ NHÀ",
                    content: "Kỹ thuật viên chỉ mở khóa khi người yêu cầu xuất trình được CCCD hợp lệ, hợp đồng thuê phòng hoặc có xác nhận bảo lãnh của Ban quản lý tòa nhà/chủ nhà."
                },
                {
                    title: "ĐIỀU 2. BẢO HÀNH KHÓA VÂN TAY VÀ BẢO MẬT MÃ SỐ",
                    content: "Bảo hành 12-24 tháng đối với thiết bị khóa thông minh. Hướng dẫn khách hàng đổi mã Master và xóa toàn bộ vân tay cài đặt thử nghiệm ngay tại chỗ."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(13),
        providerId: null,
        name: "Hợp đồng lắp đặt camera an ninh giám sát (Nghị định 13/2023/NĐ-CP)",
        description: "Hợp đồng thi công lắp camera Wifi EZVIZ, camera 360 ngoài trời tuân thủ nghiêm ngặt quyền riêng tư dữ liệu cá nhân.",
        content: {
            templateCode: "VN-13",
            documentTitle: "HỢP ĐỒNG LẮP ĐẶT CAMERA GIÁM SÁT AN NINH\n(Căn cứ Nghị định 13/2023/NĐ-CP về Bảo vệ dữ liệu cá nhân và Luật An ninh mạng)",
            sections: [
                {
                    title: "ĐIỀU 1. NGUYÊN TẮC BẢO VỆ DỮ LIỆU VÀ GÓC QUAY RIÊNG TƯ",
                    content: "Góc quay camera chỉ bao quát không gian sinh hoạt chung hoặc cổng ra vào theo yêu cầu khách hàng; tuyệt đối không hướng vào không gian riêng tư nhạy cảm."
                },
                {
                    title: "ĐIỀU 2. BÀN GIAO QUYỀN QUẢN TRỊ MASTER ĐỘC QUYỀN",
                    content: "Kỹ thuật viên bàn giao tài khoản quản trị chính (Master) cho khách hàng tự đổi mật khẩu; xóa hoàn toàn tài khoản phụ kỹ thuật để bảo đảm an toàn dữ liệu."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(14),
        providerId: null,
        name: "Hợp đồng vận chuyển nhà trọn gói (Luật Giao thông đường bộ & BLDS 2015)",
        description: "Hợp đồng chuyển trọ sinh viên, chuyển nhà trọn gói bằng xe tải 750kg kèm nhân viên bốc xếp và kiểm kê niêm phong đồ đạc.",
        content: {
            templateCode: "VN-14",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ VẬN CHUYỂN NHÀ TRỌN GÓI\n(Căn cứ Luật Giao thông đường bộ 2008 và Điều 530-541 Bộ luật Dân sự 2015)",
            sections: [
                {
                    title: "ĐIỀU 1. KIỂM KÊ VÀ ĐÓNG GÓI BẢO VỆ TÀI SẢN",
                    content: "Hai bên cùng lập Biên bản kiểm kê số lượng thùng đồ, bọc màng PE chống xước đồ gỗ và đệm xốp bóng khí cho đồ điện tử dễ vỡ trước khi bốc xếp lên xe."
                },
                {
                    title: "ĐIỀU 2. TRÁCH NHIỆM BỒI THƯỜNG THIỆT HẠI VẬN CHUYỂN",
                    content: "Đơn vị vận chuyển chịu trách nhiệm đền bù 100% giá trị thị trường nếu đồ đạc bị rơi vỡ, móp méo hoặc thất lạc trong suốt hành trình vận chuyển."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(15),
        providerId: null,
        name: "Hợp đồng cung cấp nước uống đóng bình (QCVN 6-1:2010/BYT)",
        description: "Hợp đồng cung cấp định kỳ nước khoáng Lavie 19L, Aquafina 20L tận cửa căn hộ, kiểm định nắp màng co và cọc vỏ bình.",
        content: {
            templateCode: "VN-15",
            documentTitle: "HỢP ĐỒNG CUNG CẤP NƯỚC UỐNG ĐÓNG BÌNH ĐỊNH KỲ\n(Căn cứ Quy chuẩn QCVN 6-1:2010/BYT về Nước khoáng thiên nhiên và Nước uống đóng chai)",
            sections: [
                {
                    title: "ĐIỀU 1. TIÊU CHUẨN NIÊM PHONG VÀ ĐỔI TRẢ VỎ BÌNH",
                    content: "100% bình nước giao đến còn nguyên màng co nhiệt niêm phong cổ bình và nắp vòi. Khách hàng đặt cọc 50.000 VNĐ/vỏ bình và được hoàn trả khi ngưng sử dụng."
                },
                {
                    title: "ĐIỀU 2. LỊCH GIAO HÀNG ĐỊNH KỲ TẬN CỬA",
                    content: "Nhân viên giao nước đến tận cửa căn hộ/phòng theo lịch hẹn trước; hỗ trợ đặt bình nước lên cây nước nóng lạnh của khách hàng."
                }
            ],
            requiresSignature: false,
        },
    },
    {
        id: contractTemplateId(16),
        providerId: null,
        name: "Hợp đồng dịch vụ viễn thông & Internet (Luật Viễn thông 2023)",
        description: "Hợp đồng cung cấp đường truyền Internet cáp quang Viettel 150-250Mbps, trang bị Modem WiFi 6 và truyền hình TV360.",
        content: {
            templateCode: "VN-16",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ TRUY NHẬP INTERNET CÁP QUANG\n(Căn cứ Luật Viễn thông số 24/2023/QH15 và các quy chuẩn kỹ thuật QCVN viễn thông)",
            sections: [
                {
                    title: "ĐIỀU 1. CAM KẾT BĂNG THÔNG VÀ CHẤT LƯỢNG MẠNG (SLA)",
                    content: "Bảo đảm băng thông đường truyền tối thiểu 150Mbps - 250Mbps không giới hạn dung lượng truy cập, độ trễ Ping trong nước dưới 10ms."
                },
                {
                    title: "ĐIỀU 2. THIẾT BỊ ĐẦU CUỐI VÀ HỖ TRỢ KỸ THUẬT 24/7",
                    content: "Trang bị miễn phí Modem WiFi 6 hai băng tần trong suốt thời hạn hợp đồng. Kỹ thuật viên có mặt xử lý sự cố mạng trong vòng 04 giờ làm việc."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(17),
        providerId: null,
        name: "Hợp đồng dịch vụ bảo vệ an ninh trật tự (Nghị định 96/2016/NĐ-CP)",
        description: "Hợp đồng thuê vệ sĩ, bảo vệ sự kiện theo giờ, bảo đảm an ninh trật tự và phòng chống trộm cắp tài sản.",
        content: {
            templateCode: "VN-17",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ BẢO VỆ AN NINH TRẬT TỰ\n(Căn cứ Nghị định 96/2016/NĐ-CP về Điều kiện an ninh trật tự dịch vụ bảo vệ)",
            sections: [
                {
                    title: "ĐIỀU 1. TIÊU CHUẨN NHÂN VIÊN VÀ NHIỆM VỤ CA TRỰC",
                    content: "Nhân viên bảo vệ có chứng chỉ nghiệp vụ, đồng phục chỉnh tề, trang bị công cụ hỗ trợ hợp pháp; duy trì kiểm soát cổng ra vào và tuần tra an ninh."
                },
                {
                    title: "ĐIỀU 2. TRÁCH NHIỆM BẢO ĐẢM AN NINH TÀI SẢN",
                    content: "Bên Cung cấp bảo vệ chịu trách nhiệm bồi thường thiệt hại nếu để xảy ra mất mát tài sản trong khu vực bảo vệ thuộc trách nhiệm của ca trực."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(18),
        providerId: null,
        name: "Hợp đồng thi công nội thất & tủ bếp (Luật Xây dựng & TCVN)",
        description: "Hợp đồng thiết kế thi công lắp đặt bàn học sinh viên, tủ bếp gỗ MDF lõi xanh chống ẩm An Cường.",
        content: {
            templateCode: "VN-18",
            documentTitle: "HỢP ĐỒNG THI CÔNG LẮP ĐẶT ĐỒ NỘI THẤT\n(Căn cứ Luật Xây dựng số 50/2014/QH13 và Bộ luật Dân sự 2015)",
            sections: [
                {
                    title: "ĐIỀU 1. QUY CHUẨN NGUYÊN VẬT LIỆU VÀ BẢN VẼ",
                    content: "Sử dụng đúng chủng loại gỗ công nghiệp MDF lõi xanh kháng ẩm theo thỏa thuận; thi công đúng kích thước bản vẽ kỹ thuật đã được khách hàng phê duyệt."
                },
                {
                    title: "ĐIỀU 2. THỜI HẠN BẢO HÀNH KẾT CẤU VÀ PHỤ KIỆN",
                    content: "Bảo hành 24 tháng đối với kết cấu gỗ và ray trượt, bản lề hơi giảm chấn. Sửa chữa hoặc thay mới miễn phí nếu cong vênh do lỗi nhà sản xuất."
                }
            ],
            requiresSignature: true,
        },
    },
    {
        id: contractTemplateId(19),
        providerId: null,
        name: "Hợp đồng sử dụng tiện ích hồ bơi & gym (Nghị định 36/2019/NĐ-CP)",
        description: "Hợp đồng dịch vụ thẻ bơi, tập gym thể thao định kỳ kèm nội quy cứu hộ an toàn dưới nước.",
        content: {
            templateCode: "VN-19",
            documentTitle: "HỢP ĐỒNG DỊCH VỤ TIỆN ÍCH THỂ THAO VÀ BƠI LỘI\n(Căn cứ Nghị định 36/2019/NĐ-CP về Quản lý hoạt động kinh doanh thể dục thể thao)",
            sections: [
                {
                    title: "ĐIỀU 1. TIÊU CHUẨN NƯỚC HỒ BƠI VÀ CỨU HỘ",
                    content: "Nước hồ bơi lọc tuần hoàn khử trùng công nghệ điện phân muối an toàn cho da. Luôn có nhân viên cứu hộ túc trực trong suốt khung giờ mở cửa."
                },
                {
                    title: "ĐIỀU 2. NỘI QUY AN TOÀN VÀ SỨC KHỎE NGƯỜI TẬP",
                    content: "Khách hàng tuân thủ hướng dẫn của cứu hộ viên, không sử dụng chất kích thích trước khi bơi và tự bảo quản tư trang cá nhân trong tủ khóa locker."
                }
            ],
            requiresSignature: false,
        },
    },
    {
        id: contractTemplateId(20),
        providerId: null,
        name: "Hợp đồng dịch vụ tiện ích định kỳ tổng hợp (BLDS 2015 & Luật Thương mại 2005)",
        description: "Hợp đồng cung cấp gói tiện ích cư dân tích hợp (chăm sóc căn hộ Vinhomes Care, bảo trì IT, vệ sinh định kỳ).",
        content: {
            templateCode: "VN-20",
            documentTitle: "HỢP ĐỒNG CUNG ỨNG GÓI TIỆN ÍCH CƯ DÂN TỔNG HỢP\n(Căn cứ Bộ luật Dân sự số 91/2015/QH13 và Luật Thương mại số 36/2005/QH11)",
            sections: [
                {
                    title: "ĐIỀU 1. PHẠM VI GÓI COMBO TIỆN ÍCH",
                    content: "Bao gồm các dịch vụ định kỳ: Dọn dẹp chăm sóc căn hộ 2 lần/tuần, vệ sinh rèm cửa, bảo dưỡng laptop, cứu hộ điện nước khẩn cấp."
                },
                {
                    title: "ĐIỀU 2. QUẢN LÝ CHẤT LƯỢNG VÀ THỜI GIAN ĐÁP ỨNG",
                    content: "Đơn vị quản lý điều phối nhân sự có mặt trong 30 phút đối với các yêu cầu khẩn cấp; ghi nhận nhật ký dịch vụ số minh bạch trên ứng dụng ServiceHub."
                }
            ],
            requiresSignature: true,
        },
    },
];

// 6 Quy tắc xử lý vi phạm thực tế gắn liền căn cứ pháp luật Việt Nam
const violationRulesData = [
    {
        id: 1,
        name: "Chậm thanh toán tiền thuê/dịch vụ quá 15 ngày (Điểm b Khoản 2 Điều 162 Luật Nhà ở 2023)",
        desc: "Khách hàng không hoàn tất nghĩa vụ tài chính đúng hạn quy định (Căn cứ Điểm b Khoản 2 Điều 162 Luật Nhà ở số 27/2023/QH15 và Điều 481 Bộ luật Dân sự số 91/2015/QH13).",
        target: "CUSTOMER" as const,
    },
    {
        id: 2,
        name: "Gây ồn ào mất trật tự sau 22h00 đêm (Điểm a Khoản 1 Điều 8 Nghị định 144/2021/NĐ-CP)",
        desc: "Vi phạm quy định giữ gìn yên tĩnh chung trong khu dân cư sau 22h00 (Căn cứ Điểm a Khoản 1 Điều 8 Nghị định 144/2021/NĐ-CP và Quy chế quản lý nhà chung cư Thông tư 05/2024/TT-BXD).",
        target: "CUSTOMER" as const,
    },
    {
        id: 3,
        name: "Tự ý cho lưu trú trái phép / không khai báo tạm trú (Điều 30 Luật Cư trú 2020)",
        desc: "Không thực hiện thông báo lưu trú và đăng ký tạm trú với cơ quan Nhà nước có thẩm quyền (Căn cứ Điều 30 Luật Cư trú số 68/2020/QH14 và Điều 9 Nghị định 144/2021/NĐ-CP).",
        target: "CUSTOMER" as const,
    },
    {
        id: 4,
        name: "Bàn giao phòng/thiết bị sai hiện trạng cam kết (Điều 474 Bộ luật Dân sự 2015)",
        desc: "Nhà cung cấp giao tài sản không đúng phẩm chất, số lượng hoặc hư hỏng thiết bị kỹ thuật mà không sửa chữa (Căn cứ Điều 474, 477 Bộ luật Dân sự 2015 & Điều 161 Luật Nhà ở 2023).",
        target: "PROVIDER" as const,
    },
    {
        id: 5,
        name: "Tự ý cắt điện nước hoặc tiện ích thiết yếu không báo trước (Điều 477 BLDS 2015)",
        desc: "Nhà cung cấp tự ý ngừng cung cấp điện, nước sinh hoạt trái thẩm quyền làm ảnh hưởng nghiêm trọng đến đời sống người thuê (Căn cứ Điều 477 Bộ luật Dân sự 2015 và Luật Điện lực).",
        target: "PROVIDER" as const,
    },
    {
        id: 6,
        name: "Hủy lịch hẹn dịch vụ đột xuất dưới 2 giờ (Điều 301 Luật Thương mại 2005)",
        desc: "Tự ý hủy lịch hẹn đột xuất gây lãng phí chi phí điều phối và di chuyển của đối tác (Căn cứ Điều 520 Bộ luật Dân sự 2015 và Điều 301 Luật Thương mại 2005 - trần phạt tối đa 8%).",
        target: "BOTH" as const,
    },
];

// 29 Triggers toàn diện cho 8 lớp nghiệp vụ sàn ServiceHub
const triggerDefinitionsData = [
    // 1. LIFECYCLE
    { code: "TRIG_SIGN_EXPIRY", name: "Nhắc & Hủy hợp đồng chờ ký", class: "LIFECYCLE" as const, source: "cron.hourly", action: "CANCEL_CONTRACT", risk: "LOW" as const, desc: "Nhắc ký sau 48h và tự động hủy sau 7 ngày chờ ký." },
    { code: "TRIG_CONTRACT_ACTIVATE", name: "Kích hoạt hiệu lực hợp đồng", class: "LIFECYCLE" as const, source: "servicehub.signature", action: "ACTIVATE_CONTRACT", risk: "LOW" as const, desc: "Kích hoạt hợp đồng khi đủ 2 chữ ký số và đến startDate." },
    { code: "TRIG_PREPAYMENT_EXPIRY", name: "Hủy đơn dịch vụ trả trước quá 2h", class: "LIFECYCLE" as const, source: "cron.minute", action: "CANCEL_CONTRACT", risk: "LOW" as const, desc: "Tự động hủy đơn ONE_TIME quá 2h kể từ lúc ký mà chưa thanh toán." },
    { code: "TRIG_DEPOSIT_CHECK", name: "Đôn đốc tiền cọc giữ chỗ thuê nhà", class: "LIFECYCLE" as const, source: "cron.daily", action: "SEND_REMINDER", risk: "LOW" as const, desc: "Đôn đốc nộp cọc sau 3 ngày; quá 5 ngày đề xuất hủy chuyển duyệt." },
    { code: "TRIG_CHECKIN_INSPECTION_CONFIRM", name: "Xác nhận hiện trạng nhận bàn giao", class: "LIFECYCLE" as const, source: "cron.daily", action: "CONFIRM_CHECKIN", risk: "LOW" as const, desc: "Tự động xác nhận biên bản hiện trạng sau 48h nhận phòng nếu không khiếu nại." },
    // 2. SCHEDULING
    { code: "TRIG_APPOINTMENT_REMIND", name: "Nhắc lịch hẹn dịch vụ ngoài", class: "SCHEDULING" as const, source: "cron.hourly", action: "SEND_REMINDER", risk: "LOW" as const, desc: "Nhắc lịch hẹn dịch vụ trước 24h và trước 2h." },
    { code: "TRIG_LATE_CANCELLATION", name: "Phạt hủy lịch sát giờ", class: "SCHEDULING" as const, source: "servicehub.catalog", action: "ASSESS_CANCELLATION_FEE", risk: "LOW" as const, desc: "Ghi nhận phí phạt hủy lịch dưới 2 giờ trước giờ hẹn (tuân thủ trần 8%)." },
    // 3. ACCEPTANCE
    { code: "TRIG_SILENT_ACCEPTANCE", name: "Tự động nghiệm thu theo thời hạn", class: "ACCEPTANCE" as const, source: "cron.daily", action: "AUTO_ACCEPT_SERVICE", risk: "LOW" as const, desc: "Tự động nghiệm thu giải ngân sau acceptanceDays (48h/7-14d) nếu khách im lặng." },
    { code: "TRIG_WARRANTY_EXPIRY", name: "Hết hạn bảo hành dịch vụ", class: "ACCEPTANCE" as const, source: "cron.daily", action: "CLOSE_WARRANTY", risk: "LOW" as const, desc: "Đóng ca bảo hành và giải tỏa cọc bảo hành khi hết thời hạn." },
    { code: "TRIG_CHANGE_ORDER_EXPIRY", name: "Hết hạn báo giá phát sinh", class: "ACCEPTANCE" as const, source: "cron.hourly", action: "CANCEL_CHANGE_ORDER", risk: "LOW" as const, desc: "Hủy báo giá phát sinh phụ tùng sau 24h khách không phản hồi." },
    // 4. METERING
    { code: "TRIG_METER_WINDOW_OPEN", name: "Mở kỳ chốt chỉ số công tơ", class: "METERING" as const, source: "cron.daily", action: "OPEN_METER_WINDOW", risk: "LOW" as const, desc: "Phát thông báo nhắc chốt chỉ số điện nước vào ngày quy định hàng tháng." },
    { code: "TRIG_METER_SPIKE_ALERT", name: "Cảnh báo tiêu thụ đột biến", class: "METERING" as const, source: "servicehub.billing", action: "ALERT_ANOMALY", risk: "LOW" as const, desc: "Cảnh báo nghi ngờ rò rỉ khi sản lượng điện nước tăng vọt >= 200%." },
    { code: "TRIG_METER_OVERDUE_READ", name: "Quá hạn ghi chỉ số công tơ", class: "METERING" as const, source: "cron.daily", action: "FLAG_OVERDUE_METER", risk: "LOW" as const, desc: "Bật cờ cảnh báo trễ hạn ghi chỉ số sau 3 ngày chốt sổ." },
    // 5. BILLING
    { code: "TRIG_PAYMENT_REMIND", name: "Nhắc thanh toán cước định kỳ", class: "BILLING" as const, source: "cron.daily", action: "SEND_PAYMENT_REMINDER", risk: "LOW" as const, desc: "Gửi thông báo nhắc nộp cước trước hạn 3 ngày và 1 ngày kèm VietQR." },
    { code: "TRIG_PAYMENT_SUCCESS", name: "Kích hoạt hợp đồng sau thanh toán", class: "BILLING" as const, source: "servicehub.billing", action: "ACTIVATE_PAID_CONTRACT", risk: "LOW" as const, desc: "Ghi nhận thanh toán hóa đơn cọc/trả trước thành công, gạch nợ PAID." },
    { code: "TRIG_PAYMENT_GRACE_EXCEED", name: "Cảnh báo nợ & Kích hoạt Cure Period", class: "BILLING" as const, source: "cron.daily", action: "START_CURE_PERIOD", risk: "LOW" as const, desc: "Cảnh báo nợ cước nhẹ và kích hoạt thời hạn khắc phục 10 ngày (Cure Period)." },
    { code: "TRIG_PAYMENT_CRITICAL", name: "Vi phạm nợ nghiêm trọng", class: "BILLING" as const, source: "cron.daily", action: "CREATE_VIOLATION_CASE", risk: "HIGH" as const, desc: "Nợ quá hạn liên tục >= 15 ngày, tự động tạo ViolationCase chờ duyệt chế tài." },
    // 6. EXPIRY
    { code: "TRIG_EXPIRY_NOTICE_30D", name: "Thông báo hết hạn trước 30 ngày", class: "EXPIRY" as const, source: "cron.daily", action: "PROMPT_RENEWAL", risk: "LOW" as const, desc: "Hỏi nhu cầu gia hạn hoặc thanh lý trước ngày kết thúc 30 ngày." },
    { code: "TRIG_EXPIRY_NOTICE_7D", name: "Nhắc lịch bàn giao phòng trước 7 ngày", class: "EXPIRY" as const, source: "cron.daily", action: "SEND_HANDOVER_CHECKLIST", risk: "LOW" as const, desc: "Gửi checklist kiểm kê tài sản và lịch hẹn trả phòng trước 7 ngày." },
    { code: "TRIG_CONTRACT_EXPIRE", name: "Chuyển trạng thái hết hạn hợp đồng", class: "EXPIRY" as const, source: "cron.daily", action: "MARK_EXPIRED", risk: "LOW" as const, desc: "Chuyển trạng thái hợp đồng sang EXPIRED đúng ngày endDate." },
    { code: "TRIG_POST_EXPIRY_GRACE", name: "Khóa quyền tạo biên bản cọc sau 3 ngày", class: "EXPIRY" as const, source: "cron.daily", action: "LOCK_DEPOSIT_DISPUTE", risk: "LOW" as const, desc: "Khóa quyền lập biên bản vi phạm mới sau 3 ngày kể từ ngày hết hạn." },
    { code: "TRIG_DEPOSIT_REFUND_DUE", name: "Nhắc & Mở khóa hoàn trả tiền cọc", class: "EXPIRY" as const, source: "cron.daily", action: "UNLOCK_DEPOSIT_REFUND", risk: "LOW" as const, desc: "Sau 15 ngày hết hạn nếu không có biên bản hư hại thì nhắc hoàn 100% cọc." },
    // 7. VIOLATION
    { code: "TRIG_APPEAL_WINDOW_EXPIRE", name: "Hết hạn nộp đơn khiếu nại vi phạm", class: "VIOLATION" as const, source: "cron.daily", action: "FINALIZE_VIOLATION_DECISION", risk: "LOW" as const, desc: "Chốt hiệu lực thi hành quyết định xử phạt sau 7 ngày không khiếu nại." },
    { code: "TRIG_RESTRICTION_AUTO_LIFT", name: "Tự động giải tỏa lệnh hạn chế", class: "VIOLATION" as const, source: "cron.hourly", action: "LIFT_RESTRICTION", risk: "LOW" as const, desc: "Tự động gỡ bỏ hạn chế và khôi phục quyền tài khoản khi đến endAt." },
    { code: "TRIG_APPEAL_RESOLVED", name: "Khắc phục khi khiếu nại thắng", class: "VIOLATION" as const, source: "servicehub.contract", action: "REVERT_ACTION", risk: "LOW" as const, desc: "Tự động giải tỏa tiền phạt hoặc gỡ hạn chế khi đơn khiếu nại được duyệt." },
    // 8. COMPLIANCE
    { code: "TRIG_COMPLIANCE_WARN", name: "Cảnh báo giấy phép sắp hết hạn", class: "COMPLIANCE" as const, source: "cron.daily", action: "ALERT_COMPLIANCE_EXPIRING", risk: "LOW" as const, desc: "Cảnh báo trước 30 ngày hết hạn giấy phép kinh doanh, PCCC, ATTP." },
    { code: "TRIG_COMPLIANCE_LOCK", name: "Đóng băng khi mất điều kiện kinh doanh", class: "COMPLIANCE" as const, source: "cron.daily", action: "LOCK_NEW_CONTRACTS", risk: "HIGH" as const, desc: "Khóa quyền tạo hợp đồng mới khi giấy phép kinh doanh của Provider hết hạn." },
    { code: "TRIG_PII_RETENTION_PURGE", name: "Xóa/Làm mờ PII sau thanh lý", class: "COMPLIANCE" as const, source: "cron.weekly", action: "PURGE_PII_DATA", risk: "HIGH" as const, desc: "Xóa/anonymize ảnh CCCD sau 12 tháng kể từ khi thanh lý (chặn nếu có LegalHold)." },
    { code: "TRIG_INTEGRITY_TAMPER", name: "Quét phát hiện sai lệch hash PDF", class: "COMPLIANCE" as const, source: "cron.daily", action: "FREEZE_CONTRACT_ALERT_SECURITY", risk: "HIGH" as const, desc: "Phong tỏa hợp đồng và phát alert an ninh khi mã SHA-256 PDF bị sai lệch." },
];

// Thư viện điều khoản mẫu Tier 1 (Parametric Clauses) chuẩn hóa căn cứ pháp lý (28 điều khoản tham số hóa & chuyên ngành)
const clauseDefinitionsData = [
    {
        code: "CLAUSE_PAYMENT_TERMS",
        title: "Điều khoản Thanh toán và Kỳ hạn Cước (Điều 481 BLDS 2015 & Điều 47 Luật KDBĐS 2023)",
        tier: "TIER_1" as const,
        category: "BILLING",
        markdown: "Tiền cước dịch vụ và tiền thuê được thanh toán định kỳ hàng tháng từ ngày {{due_day_start}} đến ngày {{due_day_end}} qua cổng thanh toán số ServiceHub. Căn cứ Điều 481 Bộ luật Dân sự số 91/2015/QH13 và Điều 47 Luật Kinh doanh bất động sản số 29/2023/QH15.",
        schema: { type: "object", properties: { due_day_start: { type: "number", minimum: 1, maximum: 31 }, due_day_end: { type: "number", minimum: 1, maximum: 31 } }, required: ["due_day_start", "due_day_end"] },
        triggerCode: "TRIG_PAYMENT_REMIND",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_DEPOSIT_SECURITY",
        title: "Điều khoản Tiền Đặt Cọc và Hoàn Trả (Điều 328 BLDS 2015 & Điều 162 Luật Nhà ở 2023)",
        tier: "TIER_1" as const,
        category: "LIFECYCLE",
        markdown: "Bên thuê đặt cọc số tiền {{deposit_amount}} VNĐ để bảo đảm thực hiện hợp đồng. Tiền cọc được hoàn trả trong vòng {{refund_days}} ngày làm việc sau khi kết thúc hợp đồng nếu không có hư hại tài sản. Căn cứ Điều 328 Bộ luật Dân sự 2015 và Điều 162 Luật Nhà ở số 27/2023/QH15.",
        schema: { type: "object", properties: { deposit_amount: { type: "number" }, refund_days: { type: "number", default: 15 } }, required: ["deposit_amount"] },
        triggerCode: "TRIG_DEPOSIT_REFUND_DUE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=209627",
    },
    {
        code: "CLAUSE_SERVICE_ACCEPTANCE",
        title: "Điều khoản Nghiệm thu Dịch vụ Ngoài (Điều 79, 80 Luật Thương mại 2005 & Điều 519 BLDS 2015)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Sau khi đơn vị cung ứng báo hoàn thành dịch vụ, khách hàng có {{acceptance_days}} ngày để kiểm tra chất lượng và xác nhận nghiệm thu hoặc khiếu nại. Căn cứ Điều 79, 80 Luật Thương mại số 36/2005/QH11 và Điều 519 Bộ luật Dân sự 2015.",
        schema: { type: "object", properties: { acceptance_days: { type: "number", default: 2 } }, required: ["acceptance_days"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=14765",
    },
    {
        code: "CLAUSE_PROPERTY_INSPECTION",
        title: "Điều khoản Hiện trạng Nhận Bàn giao (Điều 474 BLDS 2015 & Mẫu số 04 NĐ 96/2024/NĐ-CP)",
        tier: "TIER_1" as const,
        category: "LIFECYCLE",
        markdown: "Bên thuê có trách nhiệm kiểm tra và xác nhận biên bản hiện trạng bàn giao tài sản trong vòng {{inspection_hours}} giờ kể từ thời điểm nhận phòng. Căn cứ Điều 474 Bộ luật Dân sự 2015 và Mẫu số 04 Nghị định số 96/2024/NĐ-CP.",
        schema: { type: "object", properties: { inspection_hours: { type: "number", default: 48 } }, required: ["inspection_hours"] },
        triggerCode: "TRIG_CHECKIN_INSPECTION_CONFIRM",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=210798",
    },
    {
        code: "CLAUSE_FOOD_SAFETY_RECORD",
        title: "Cam kết An toàn thực phẩm và Lưu mẫu 24h (Điều 5 Luật ATTP 2010)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Nhà cung cấp cam kết nguồn thực phẩm có nguồn gốc xuất xứ rõ ràng và thực hiện lưu mẫu thức ăn tối thiểu {{retention_hours}} giờ theo quy định của Bộ Y tế. Căn cứ Điều 5 Luật An toàn thực phẩm số 55/2010/QH12.",
        schema: { type: "object", properties: { retention_hours: { type: "number", default: 24 } }, required: ["retention_hours"] },
        triggerCode: "TRIG_COMPLIANCE_WARN",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=95856",
    },
    {
        code: "CLAUSE_FOOD_POISONING_INSURANCE",
        title: "Bảo hiểm Trách nhiệm Sự cố Ngộ độc Thực phẩm (Luật ATTP 2010 & BLDS 2015)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Bên Cung cấp duy trì gói bảo hiểm trách nhiệm sản phẩm với mức bảo hiểm tối đa {{coverage_amount}} VNĐ/vụ cho trường hợp xảy ra sự cố ngộ độc thực phẩm. Căn cứ Điều 584, 585 Bộ luật Dân sự 2015.",
        schema: { type: "object", properties: { coverage_amount: { type: "number", default: 50000000 } }, required: ["coverage_amount"] },
        triggerCode: "TRIG_COMPLIANCE_LOCK",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=95856",
    },
    {
        code: "CLAUSE_LOCKSMITH_IDENTITY_CHECK",
        title: "Xác minh Căn cước và Quyền sở hữu trước khi Mở khóa (NĐ 96/2016/NĐ-CP)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Kỹ thuật viên bắt buộc chụp ảnh đối soát CCCD và bằng chứng quyền thuê phòng của người yêu cầu trước khi tiến hành mở khóa. Căn cứ Điều 7 Nghị định số 96/2016/NĐ-CP.",
        schema: { type: "object", properties: { id_verified: { type: "boolean", default: true } }, required: ["id_verified"] },
        triggerCode: "TRIG_PII_RETENTION_PURGE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=185565",
    },
    {
        code: "CLAUSE_CAMERA_PRIVACY_PROTECTION",
        title: "Bảo mật Hình ảnh Camera và Quyền riêng tư (NĐ 13/2023/NĐ-CP)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Bên Lắp đặt cam kết thiết bị không cài đặt mã độc hoặc cửa sau (backdoor), tôn trọng tuyệt đối dữ liệu hình ảnh cá nhân của khách hàng theo Nghị định số 13/2023/NĐ-CP.",
        schema: { type: "object", properties: { privacy_mode: { type: "boolean", default: true } }, required: ["privacy_mode"] },
        triggerCode: "TRIG_INTEGRITY_TAMPER",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=207705",
    },
    {
        code: "CLAUSE_CAMERA_MASTER_HANDOVER",
        title: "Bàn giao Tài khoản Quản trị Master Camera (Luật An ninh mạng 2018)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Bàn giao quyền quản trị Master độc quyền cho khách hàng trong vòng {{handover_minutes}} phút sau khi cấu hình xong. Căn cứ Luật An ninh mạng số 24/2018/QH14.",
        schema: { type: "object", properties: { handover_minutes: { type: "number", default: 30 } }, required: ["handover_minutes"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=194098",
    },
    {
        code: "CLAUSE_PEST_CHEMICAL_SAFETY",
        title: "Thời gian Cách ly An toàn Hóa chất Diệt côn trùng (Thông tư Bộ Y tế)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Người sử dụng dịch vụ tuân thủ thời gian cách ly tối thiểu {{quarantine_hours}} giờ kể từ thời điểm phun thuốc sinh học. Căn cứ Thông tư Bộ Y tế về quản lý hóa chất diệt khuẩn.",
        schema: { type: "object", properties: { quarantine_hours: { type: "number", default: 2 } }, required: ["quarantine_hours"] },
        triggerCode: "TRIG_COMPLIANCE_WARN",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=185565",
    },
    {
        code: "CLAUSE_LAUNDRY_FABRIC_INDEMNITY",
        title: "Giới hạn Bồi thường Hư hỏng Sợi vải Giặt là (Điều 517 BLDS 2015)",
        tier: "TIER_1" as const,
        category: "VIOLATION",
        markdown: "Trường hợp xảy ra co rút, phai màu do lỗi giặt ủi, mức bồi thường được xác định tối đa {{indemnity_multiplier}} lần giá dịch vụ món đồ. Căn cứ Điều 517 Bộ luật Dân sự 2015.",
        schema: { type: "object", properties: { indemnity_multiplier: { type: "number", default: 10 } }, required: ["indemnity_multiplier"] },
        triggerCode: "TRIG_APPEAL_WINDOW_EXPIRE",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_APPLIANCE_PARTS_WARRANTY",
        title: "Thời hạn Bảo hành Phụ tùng Điện lạnh (Luật Thương mại 2005)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Linh kiện thay thế máy lạnh, máy giặt được bảo hành chính hãng trong thời hạn {{warranty_months}} tháng kể từ ngày nghiệm thu. Căn cứ Điều 49 Luật Thương mại số 36/2005/QH11.",
        schema: { type: "object", properties: { warranty_months: { type: "number", default: 3 } }, required: ["warranty_months"] },
        triggerCode: "TRIG_WARRANTY_EXPIRY",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=14765",
    },
    {
        code: "CLAUSE_MOVING_INVENTORY_RECORD",
        title: "Biên bản Kiểm kê Đồ đạc Vận chuyển Trọn gói (Điều 535 BLDS 2015)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Lập danh mục kiểm kê số lượng kiện hàng trước khi niêm phong thùng xe và đối soát nguyên vẹn sau khi dỡ hàng. Căn cứ Điều 535, 536 Bộ luật Dân sự 2015.",
        schema: { type: "object", properties: { item_count: { type: "number", default: 1 } }, required: ["item_count"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_SECURITY_GUARD_POST_DUTY",
        title: "Tiêu chuẩn Ca trực và Tác phong An ninh (Nghị định 96/2016/NĐ-CP)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Nhân viên bảo vệ duy trì ca trực liên tục {{shift_hours}} giờ, không rời bỏ vị trí gác và chấp hành quy trình ghi sổ trực nhật. Căn cứ Nghị định 96/2016/NĐ-CP.",
        schema: { type: "object", properties: { shift_hours: { type: "number", default: 8 } }, required: ["shift_hours"] },
        triggerCode: "TRIG_COMPLIANCE_WARN",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=185565",
    },
    {
        code: "CLAUSE_FURNITURE_MATERIAL_ACCEPTANCE",
        title: "Kiểm tra Cốt gỗ Chống ẩm và Ray trượt Nội thất (Luật Xây dựng 2014)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Nghiệm thu đúng cốt gỗ MDF lõi xanh kháng ẩm tỷ trọng cao và phụ kiện ray trượt bản lề bảo hành {{hardware_warranty_years}} năm. Căn cứ Luật Xây dựng số 50/2014/QH13.",
        schema: { type: "object", properties: { hardware_warranty_years: { type: "number", default: 2 } }, required: ["hardware_warranty_years"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=175253",
    },
    {
        code: "CLAUSE_POOL_GYM_SAFETY_RULES",
        title: "Nội quy Cứu hộ và An toàn Hồ bơi Thể thao (Nghị định 36/2019/NĐ-CP)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Người sử dụng chấp hành biển báo độ sâu và hướng dẫn của cứu hộ viên; hồ bơi duy trì chỉ số Clo dư {{chlorine_ppm}} ppm an toàn theo Nghị định số 36/2019/NĐ-CP.",
        schema: { type: "object", properties: { chlorine_ppm: { type: "number", default: 1.5 } }, required: ["chlorine_ppm"] },
        triggerCode: "TRIG_COMPLIANCE_WARN",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=197022",
    },
    {
        code: "CLAUSE_WATER_BOTTLE_SEAL_RETURN",
        title: "Cam kết Niêm phong Màng co và Thu hồi Vỏ bình (QCVN 6-1:2010/BYT)",
        tier: "TIER_1" as const,
        category: "LIFECYCLE",
        markdown: "Bình nước giao đến phải nguyên niêm phong màng co nhiệt của nhà sản xuất; hoàn trả 100% tiền cọc vỏ bình {{deposit_per_bottle}} VNĐ/bình khi thanh lý hợp đồng.",
        schema: { type: "object", properties: { deposit_per_bottle: { type: "number", default: 50000 } }, required: ["deposit_per_bottle"] },
        triggerCode: "TRIG_PREPAYMENT_EXPIRY",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=95856",
    },
    {
        code: "CLAUSE_INTERNET_SLA_BANDWIDTH",
        title: "Cam kết Tốc độ Băng thông Tối thiểu (Luật Viễn thông 2023)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Nhà mạng cam kết duy trì tốc độ trong nước tối thiểu {{min_bandwidth_mbps}} Mbps và hỗ trợ xử lý đứt cáp trong vòng 24 giờ. Căn cứ Luật Viễn thông số 24/2023/QH15.",
        schema: { type: "object", properties: { min_bandwidth_mbps: { type: "number", default: 150 } }, required: ["min_bandwidth_mbps"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=209562",
    },
    {
        code: "CLAUSE_MAID_CONFIDENTIALITY",
        title: "Bảo mật Thông tin và Quyền riêng tư Gia đình (Bộ luật Lao động 2019)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Người giúp việc cam kết bảo mật tuyệt đối thông tin sinh hoạt, đời tư và hình ảnh trong khuôn viên nhà gia chủ. Căn cứ Điều 162 Bộ luật Lao động 2019.",
        schema: { type: "object", properties: { nda_signed: { type: "boolean", default: true } }, required: ["nda_signed"] },
        triggerCode: "TRIG_COMPLIANCE_LOCK",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=198540",
    },
    {
        code: "CLAUSE_CLEANING_CHEMICAL_ECO",
        title: "Sử dụng Dung dịch Tẩy rửa Sinh học An toàn (QCVN Môi trường)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Đơn vị vệ sinh cam kết sử dụng 100% hóa chất tẩy rửa có chứng nhận sinh học, không ăn mòn thiết bị vệ sinh cao cấp và không gây kích ứng da.",
        schema: { type: "object", properties: { eco_certified: { type: "boolean", default: true } }, required: ["eco_certified"] },
        triggerCode: "TRIG_COMPLIANCE_WARN",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=185565",
    },
    {
        code: "CLAUSE_ELECTRICAL_FIRE_SAFETY",
        title: "Cam kết An toàn Tải điện và Thiết bị Chống giật (Luật Điện lực & PCCC)",
        tier: "TIER_1" as const,
        category: "COMPLIANCE",
        markdown: "Mọi mối nối dây điện phải bọc gen chịu nhiệt và lắp đặt aptomat chống rò RCCB dòng ngắt rò không quá {{leak_current_ma}} mA. Căn cứ Luật Điện lực và Luật PCCC.",
        schema: { type: "object", properties: { leak_current_ma: { type: "number", default: 30 } }, required: ["leak_current_ma"] },
        triggerCode: "TRIG_COMPLIANCE_WARN",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=210798",
    },
    {
        code: "CLAUSE_PLUMBING_PRESSURE_TEST",
        title: "Kiểm tra Áp lực và Chống thấm Đường ống Nước (QCVN Cấp thoát nước)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Kiểm tra thử áp lực đường ống nước ở mức {{pressure_bar}} bar trong 15 phút, bảo đảm không có hiện tượng rò rỉ trước khi bàn giao hoàn công.",
        schema: { type: "object", properties: { pressure_bar: { type: "number", default: 4 } }, required: ["pressure_bar"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_AIRBNB_TURNOVER_INSPECTION",
        title: "Tiêu chuẩn Kiểm phòng và Thay giặt Drap Homestay 4 Sao (Luật Du lịch 2017)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Kiểm tra hiện trạng phòng, thay mới toàn bộ drap giường và khăn tắm được giặt sấy nhiệt trước {{checkin_deadline_hour}}h00 ngày khách mới nhận phòng.",
        schema: { type: "object", properties: { checkin_deadline_hour: { type: "number", default: 14 } }, required: ["checkin_deadline_hour"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=190367",
    },
    {
        code: "CLAUSE_AUTO_INTERIOR_CARE",
        title: "Bảo đảm An toàn Bề mặt Da Nội thất Ô tô (Điều 517 BLDS 2015)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Sử dụng tinh dầu xông Nano bạc chuyên dụng cho ô tô, cam kết không gây ố mốc hoặc bong tróc bề mặt da cao cấp của xe hơi gia đình.",
        schema: { type: "object", properties: { nano_silver_certified: { type: "boolean", default: true } }, required: ["nano_silver_certified"] },
        triggerCode: "TRIG_SILENT_ACCEPTANCE",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_CHANGE_ORDER_APPROVAL",
        title: "Quy trình Phê duyệt Chi phí Phát sinh (Điều 516 BLDS 2015)",
        tier: "TIER_1" as const,
        category: "ACCEPTANCE",
        markdown: "Bất kỳ chi phí vật tư phát sinh ngoài gói dịch vụ phải được khách hàng xác nhận điện tử trên ServiceHub trong vòng {{approval_hours}} giờ trước khi thi công.",
        schema: { type: "object", properties: { approval_hours: { type: "number", default: 24 } }, required: ["approval_hours"] },
        triggerCode: "TRIG_CHANGE_ORDER_EXPIRY",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_CURE_PERIOD_STANDARD",
        title: "Thời hạn Khắc phục Vi phạm 10 ngày (Điều 428 BLDS 2015)",
        tier: "TIER_1" as const,
        category: "BILLING",
        markdown: "Bên bị vi phạm cấp thời hạn khắc phục {{cure_days}} ngày trước khi tiến hành chấm dứt hợp đồng hoặc áp dụng chế tài hạn chế. Căn cứ Điều 428 Bộ luật Dân sự 2015.",
        schema: { type: "object", properties: { cure_days: { type: "number", default: 10 } }, required: ["cure_days"] },
        triggerCode: "TRIG_PAYMENT_GRACE_EXCEED",
        legalUrl: "https://vanban.chinhphu.vn/?classid=1&docid=183188",
    },
    {
        code: "CLAUSE_LIQUIDATED_DAMAGES_CAP",
        title: "Khống chế Trần phạt Vi phạm Hợp đồng dưới 8% (Điều 301 Luật Thương mại 2005)",
        tier: "TIER_1" as const,
        category: "SCHEDULING",
        markdown: "Tổng mức phạt vi phạm nghĩa vụ do hai bên thỏa thuận nhưng không được vượt quá {{max_penalty_percent}}% giá trị phần nghĩa vụ bị vi phạm. Căn cứ Điều 301 Luật Thương mại 2005.",
        schema: { type: "object", properties: { max_penalty_percent: { type: "number", default: 8 } }, required: ["max_penalty_percent"] },
        triggerCode: "TRIG_LATE_CANCELLATION",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=14765",
    },
    {
        code: "CLAUSE_DIGITAL_SIGNATURE_PROOF",
        title: "Giá trị Chứng cứ Toàn vẹn của Chữ ký số và Mã băm SHA-256 (Luật GDĐT 2023)",
        tier: "TIER_1" as const,
        category: "LIFECYCLE",
        markdown: "Hợp đồng ký số có gắn mã băm bất biến SHA-256 có giá trị chứng cứ đầy đủ trước Tòa án nhân dân và cơ quan trọng tài thương mại. Căn cứ Điều 12, 13 Luật Giao dịch điện tử số 20/2023/QH15.",
        schema: { type: "object", properties: { hash_algorithm: { type: "string", default: "SHA-256" } }, required: ["hash_algorithm"] },
        triggerCode: "TRIG_CONTRACT_ACTIVATE",
        legalUrl: "https://vanban.chinhphu.vn/default.aspx?docid=208166",
    },
];

async function main() {
    console.log("--> Đang seed Contract Service...");

    // 1. CLEAR DỮ LIỆU CŨ THEO ĐÚNG THỨ TỰ PHỤ THUỘC
    await prisma.documentVector.deleteMany();
    await prisma.legalHold.deleteMany();
    await prisma.violationAppeal.deleteMany();
    await prisma.restriction.deleteMany();
    await prisma.violationAction.deleteMany();
    await prisma.violationEvidence.deleteMany();
    await prisma.violationCase.deleteMany();
    await prisma.violationRule.deleteMany();

    await prisma.triggerExecution.deleteMany();
    await prisma.contractRenewalRequest.deleteMany();
    await prisma.contractRevision.deleteMany();
    await prisma.contractTerm.deleteMany();
    await prisma.term.deleteMany();
    await prisma.contractFile.deleteMany();
    await prisma.contractService.deleteMany();
    await prisma.billingPeriod.deleteMany();
    await prisma.contract.updateMany({ where: { renewedFromContractId: { not: null } }, data: { renewedFromContractId: null } });
    await prisma.contract.deleteMany();
    await prisma.idempotencyRecord.deleteMany();
    await prisma.outboxMessage.deleteMany();
    await prisma.inboxMessage.deleteMany();

    await prisma.templateVariable.deleteMany();
    await prisma.contractTemplate.deleteMany();
    await prisma.clauseVersion.deleteMany();
    await prisma.clauseDefinition.deleteMany();
    await prisma.triggerVersion.deleteMany();
    await prisma.triggerDefinition.deleteMany();

    // 2. TẠO CÁC ĐIỀU KHOẢN, MẪU HỢP ĐỒNG & BIẾN MẪU
    await prisma.term.createMany({
        data: activeTerms.map((content, idx) => ({
            id: termId(idx + 1),
            content,
            status: "ACTIVE" as const,
            createdAt: now,
        })),
        skipDuplicates: true,
    });

    await prisma.contractTemplate.createMany({
        data: contractTemplates.map(t => ({
            id: t.id,
            providerId: t.providerId,
            name: t.name,
            description: t.description,
            content: t.content,
            status: "ACTIVE" as const,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    await prisma.templateVariable.createMany({
        data: templateVariables.map(([key, label, groupName], idx) => ({
            id: templateVariableId(idx + 1),
            key,
            label,
            groupName,
        })),
        skipDuplicates: true,
    });

    // 2.1 TẠO ĐỊNH NGHĨA 29 TRIGGERS VÀ TRIGGER VERSIONS
    console.log("    -> Đang khởi tạo 29 Trigger Definitions & Versions...");
    await prisma.triggerDefinition.createMany({
        data: triggerDefinitionsData.map((t, idx) => ({
            id: triggerDefinitionId(idx + 1),
            code: t.code,
            name: t.name,
            description: t.desc,
            triggerClass: t.class,
            eventSource: t.source,
            defaultAction: t.action,
            riskLevel: t.risk,
            isActive: true,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    await prisma.triggerVersion.createMany({
        data: triggerDefinitionsData.map((t, idx) => ({
            id: triggerVersionId(idx + 1),
            triggerDefinitionId: triggerDefinitionId(idx + 1),
            version: 1,
            conditionAst: { "==": [{ "var": "triggerCode" }, t.code] },
            actionConfig: { action: t.action, defaultRisk: t.risk },
            effectiveFrom: now,
            status: "EFFECTIVE" as const,
            createdAt: now,
        })),
        skipDuplicates: true,
    });

    // 2.2 TẠO THƯ VIỆN ĐIỀU KHOẢN ĐA TẦNG (TIER 1 CLAUSES)
    console.log("    -> Đang khởi tạo Clause Definitions & Versions...");
    await prisma.clauseDefinition.createMany({
        data: clauseDefinitionsData.map((c, idx) => ({
            id: clauseDefinitionId(idx + 1),
            code: c.code,
            title: c.title,
            tier: c.tier,
            category: c.category,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    const triggerMap = new Map<string, string>();
    triggerDefinitionsData.forEach((t, idx) => {
        triggerMap.set(t.code, triggerVersionId(idx + 1));
    });

    await prisma.clauseVersion.createMany({
        data: clauseDefinitionsData.map((c, idx) => ({
            id: clauseVersionId(idx + 1),
            clauseDefinitionId: clauseDefinitionId(idx + 1),
            version: 1,
            markdownText: c.markdown,
            parametersSchema: c.schema,
            triggerVersionId: triggerMap.get(c.triggerCode) || null,
            legalBasisUrl: c.legalUrl,
            effectiveFrom: now,
            status: "EFFECTIVE" as const,
            createdAt: now,
        })),
        skipDuplicates: true,
    });

    // 3. TẠO 160 HỢP ĐỒNG VỚI ĐỦ CÁC TRƯỜNG HỢP VÒNG ĐỜI
    // 120 Hợp đồng BĐS / Housing (Provider 1 -> 10)
    // 40 Hợp đồng Dịch vụ ngoài (Provider 11 -> 25)
    const contractInserts = [];
    const contractFileInserts = [];
    const contractServiceInserts = [];
    const contractTermInserts = [];
    const billingPeriodInserts = [];

    let contractCounter = 1;
    let fileCounter = 1;
    let cServiceCounter = 1;
    let cTermCounter = 1;


    // --- A. 120 HỢP ĐỒNG HOUSING (Có roomId) ---
    // Phân bổ: 10 Provider BĐS x 12 hợp đồng
    for (let pNum = 1; pNum <= 10; pNum++) {
        for (let cIdx = 1; cIdx <= 12; cIdx++) {
            const currentContractNum = contractCounter;
            const cId = contract(currentContractNum);
            const custId = userId(101 + ((currentContractNum - 1) % 60)); // Khách hàng 101 -> 160
            const assignedRoomId = roomId(((pNum - 1) * 40) + cIdx); // Ghép vào 1 phòng thực tế của BĐS

            // Trạng thái hợp đồng phân bổ thực tế:
            // cIdx 1: DRAFT do khách hàng tạo yêu cầu dịch vụ (YCDV-...)
            // cIdx 2: DRAFT do provider đã duyệt và đang hoàn thiện thông tin (HD-...)
            // cIdx 3, 4: PENDING_SIGNATURE (Chờ ký số, có PDF & SHA-256 hash)
            // cIdx 5..9: ACTIVE (Đang có hiệu lực, đã ký số GPG, có PDF & hash)
            // cIdx 10: ACTIVE (Không yêu cầu ký số)
            // cIdx 11: EXPIRED (Hết hạn lưu trú)
            // cIdx 12: TERMINATED (Chấm dứt trước hạn do vi phạm hoặc thỏa thuận)
            let status: "DRAFT" | "PENDING_SIGNATURE" | "PENDING_PAYMENT" | "ACTIVE" | "EXPIRED" | "TERMINATED" = "ACTIVE";
            let requireSignature = true;
            let contractCode = `HD-2026-${String(currentContractNum).padStart(4, "0")}`;
            let signedAt: Date | null = new Date(now.getFullYear(), now.getMonth() - 5, 2, 10, 0, 0);
            let startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
            let endDate: Date | null = new Date(now.getFullYear(), now.getMonth() + 7, 0);

            if (cIdx === 1) {
                status = "DRAFT";
                contractCode = `YCDV-2026-${String(currentContractNum).padStart(4, "0")}`;
                signedAt = null;
                startDate = new Date(now.getTime() - 4 * 3600000); // 4 giờ trước
                endDate = new Date(now.getFullYear() + 1, now.getMonth(), 1);
            } else if (cIdx === 2) {
                status = "DRAFT";
                signedAt = null;
                startDate = new Date(now.getTime() - 24 * 3600000); // 1 ngày trước
                endDate = new Date(now.getFullYear() + 1, now.getMonth(), 1);
            } else if (cIdx === 3) {
                status = "PENDING_SIGNATURE";
                signedAt = null;
                startDate = new Date(now.getTime() - 6 * 3600000); // 6 giờ trước
                endDate = new Date(now.getFullYear() + 1, now.getMonth(), 1);
            } else if (cIdx === 4) {
                status = "PENDING_PAYMENT";
                // Đặt signedAt = null cho hợp đồng thuê phòng chờ cọc để cron prepayment 2h không tự hủy sạch mẫu PENDING_PAYMENT gốc
                signedAt = null;
                startDate = new Date(now.getTime() - 12 * 3600000);
                endDate = new Date(now.getFullYear() + 1, now.getMonth(), 1);
            } else if (cIdx === 5) {
                status = "ACTIVE";
                signedAt = new Date(now.getFullYear(), now.getMonth() - 5, 2, 9, 0, 0);
                startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
                endDate = new Date(now.getFullYear(), now.getMonth() + 7, 0);
            } else if (cIdx === 6) {
                // Hợp đồng Căn hộ sắp hết hạn trong 4 ngày tới (Kịch bản vàng cho AI Copilot)
                status = "ACTIVE";
                signedAt = new Date(now.getFullYear(), now.getMonth() - 11, 5);
                startDate = new Date(now.getFullYear(), now.getMonth() - 11, 1);
                endDate = new Date(now.getTime() + 4 * 24 * 3600000);
            } else if (cIdx === 7) {
                // Hợp đồng Căn hộ sắp hết hạn trong 15 ngày tới
                status = "ACTIVE";
                signedAt = new Date(now.getFullYear(), now.getMonth() - 11, 16);
                startDate = new Date(now.getFullYear(), now.getMonth() - 11, 15);
                endDate = new Date(now.getTime() + 15 * 24 * 3600000);
            } else if (cIdx === 10) {
                status = "ACTIVE";
                requireSignature = false;
                signedAt = null; // Không cần ký
                startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
                endDate = new Date(now.getFullYear(), now.getMonth() + 7, 0);
            } else if (cIdx === 11) {
                status = "EXPIRED";
                startDate = new Date("2024-01-01");
                endDate = new Date("2024-12-31");
                signedAt = new Date("2024-01-02");
            } else if (cIdx === 12) {
                status = "TERMINATED";
                startDate = new Date("2025-06-01");
                endDate = new Date("2025-11-15");
                signedAt = new Date("2025-06-02");
            }

            const accommodationDeposit = (3000000 + ((pNum * 7 + cIdx * 5) % 4) * 1000000); // 3M, 4M, 5M, 6M
            contractInserts.push({
                id: cId,
                contractNumber: contractCode,
                providerId: providerId(pNum),
                roomId: assignedRoomId,
                customerId: custId,
                startDate,
                endDate,
                status,
                requireSignature,
                signedAt,
                depositAmount: accommodationDeposit as any,
                termsParameters: {
                    depositRefundDays: 15,
                    meterBillingDay: 25,
                    paymentDueDays: 5,
                    curePeriodDays: 10,
                },
                createdAt: startDate,
                updatedAt: (status === "EXPIRED" || status === "TERMINATED") ? now : (signedAt || startDate),
            });

            // Để trống contractFile để findSigningFile tự động biên dịch PDF thật bằng PDFKit khi xem/tải


            // Gắn dịch vụ thuê nhà + điện nước kèm theo (ServicePrice chuẩn từ catalog)
            const housingPriceId = priceId((pNum - 1) * 3 + 1);
            const elecPriceId = priceId((pNum - 1) * 3 + 2);
            const waterPriceId = priceId((pNum - 1) * 3 + 3);

            contractServiceInserts.push({
                id: contractService(cServiceCounter++),
                contractId: cId,
                servicePriceId: housingPriceId,
                quantity: "1.00" as any,
                createdAt: startDate,
            });
            contractServiceInserts.push({
                id: contractService(cServiceCounter++),
                contractId: cId,
                servicePriceId: elecPriceId,
                quantity: "1.00" as any,
                createdAt: startDate,
            });
            contractServiceInserts.push({
                id: contractService(cServiceCounter++),
                contractId: cId,
                servicePriceId: waterPriceId,
                quantity: "1.00" as any,
                createdAt: startDate,
            });

            // Gắn 12 điều khoản pháp lý
            for (let t = 1; t <= 12; t++) {
                contractTermInserts.push({
                    id: contractTermId(cTermCounter++),
                    contractId: cId,
                    termId: termId(t),
                    createdAt: startDate,
                });
            }

            // Gắn 12 kỳ thanh toán cho các hợp đồng ACTIVE & EXPIRED
            if (status === "ACTIVE" || status === "EXPIRED") {
                for (let m = 0; m < 12; m++) {
                    const startYear = startDate.getFullYear();
                    const startMonth = startDate.getMonth() + m;
                    const pStart = new Date(startYear, startMonth, 1);
                    const pEnd = new Date(startYear, startMonth + 1, 0);

                    billingPeriodInserts.push({
                        id: periodId((currentContractNum - 1) * 12 + m + 1),
                        contractId: cId,
                        periodStart: pStart,
                        periodEnd: pEnd,
                        createdAt: pStart,
                        updatedAt: pStart,
                    });
                }
            }

            contractCounter++;
        }
    }

    // --- B. HỢP ĐỒNG DỊCH VỤ NGOÀI (EXTERNAL SERVICES, roomId: null) ---
    // Phân bổ cho các nhà cung cấp 11 -> 26 (bao gồm Provider 26 của support@vinhomes.vn)
    for (let extIdx = 1; extIdx <= 48; extIdx++) {
        const currentContractNum = contractCounter;
        const cId = contract(currentContractNum);
        const pNum = 11 + ((extIdx - 1) % 16); // Provider 11 -> 26
        const custId = userId(101 + ((extIdx * 3) % 60));

        let status: "DRAFT" | "PENDING_SIGNATURE" | "PENDING_PAYMENT" | "ACTIVE" | "CANCELLED" = "ACTIVE";
        let contractCode = `HD-DV-${String(currentContractNum).padStart(4, "0")}`;
        let startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
        let endDate: Date | null = new Date(now.getFullYear(), now.getMonth() + 6, 0);
        let signedAt: Date | null = new Date(now.getFullYear(), now.getMonth() - 5, 2, 9, 30, 0);

        if (pNum === 26) {
            const vhStep = Math.floor(extIdx / 16); // 1, 2, 3
            if (vhStep === 1) {
                // Hợp đồng 136: Sắp hết hạn trong 5 ngày (để kích hoạt Action Intent gia hạn hợp đồng)
                status = "ACTIVE";
                startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
                endDate = new Date(now.getTime() + 5 * 86400000);
                signedAt = new Date(now.getFullYear(), now.getMonth() - 5, 2);
            } else if (vhStep === 2) {
                // Hợp đồng 152: Đang hiệu lực, còn 9 tháng
                status = "ACTIVE";
                startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
                endDate = new Date(now.getFullYear(), now.getMonth() + 9, 10);
                signedAt = new Date(now.getFullYear(), now.getMonth() - 5, 2);
            } else {
                // Hợp đồng 168: Yêu cầu mới chờ khách xác nhận và ký số
                status = "PENDING_SIGNATURE";
                startDate = new Date(now.getTime() - 5 * 3600000);
                endDate = new Date(now.getFullYear(), now.getMonth() + 6, 0);
                signedAt = null;
                contractCode = `YCDV-${String(currentContractNum).padStart(4, "0")}`;
            }
        } else if (extIdx <= 5) {
            status = "DRAFT";
            contractCode = `YCDV-${String(currentContractNum).padStart(4, "0")}`;
            startDate = new Date(now.getTime() - 12 * 3600000);
            signedAt = null;
        } else if (extIdx <= 8) {
            status = "PENDING_SIGNATURE";
            startDate = new Date(now.getTime() - 24 * 3600000);
            signedAt = null;
        } else if (extIdx <= 10) {
            status = "PENDING_PAYMENT";
            startDate = new Date(now.getTime() - 6 * 3600000);
            signedAt = new Date(now.getTime() - 5 * 3600000);
        } else if (extIdx > 35) {
            status = "CANCELLED";
            signedAt = null;
            startDate = new Date(now.getFullYear(), now.getMonth() - 6, 1);
            endDate = new Date(now.getFullYear(), now.getMonth() - 5, 15);
        }

        const extDeposit = extIdx % 4 === 0 ? 500000 : 0;
        contractInserts.push({
            id: cId,
            contractNumber: contractCode,
            providerId: providerId(pNum),
            roomId: null, // Không có room_id vì là external service
            customerId: custId,
            startDate,
            endDate,
            status,
            requireSignature: true,
            signedAt,
            depositAmount: extDeposit as any,
            termsParameters: {
                silentAcceptanceHours: 48,
                warrantyPeriodMonths: 3,
                cancellationFreeHours: 2,
                lateCancellationFee: 50000,
            },
            createdAt: startDate,
            updatedAt: signedAt || startDate,
        });

        // Để trống contractFile để findSigningFile tự động biên dịch PDF thật bằng PDFKit khi xem/tải


        // Gắn ServicePrice từ catalog (External services có priceId từ 31 trở đi)
        // Gắn ServicePrice từ catalog (External services có priceId từ 31 đến 57)
        const extPriceMap: Record<number, number> = {
            11: 31, 12: 33, 13: 35, 14: 37, 15: 39,
            16: 41, 17: 43, 18: 45, 19: 47, 20: 48,
            21: 50, 22: 51, 23: 52, 24: 53, 25: 54,
            26: 56,
        };
        const extPriceId = priceId(extPriceMap[pNum] || 31);
        contractServiceInserts.push({
            id: contractService(cServiceCounter++),
            contractId: cId,
            servicePriceId: extPriceId,
            quantity: "1.00" as any,
            createdAt: startDate,
        });

        // Gắn điều khoản chuẩn (Đầy đủ 12 điều khoản pháp lý quy chuẩn)
        for (let t = 1; t <= 12; t++) {
            contractTermInserts.push({
                id: contractTermId(cTermCounter++),
                contractId: cId,
                termId: termId(t),
                createdAt: startDate,
            });
        }

        if (status === "ACTIVE") {
            for (let m = 0; m < 12; m++) {
                const startYear = startDate.getFullYear();
                const startMonth = startDate.getMonth() + m;
                const pStart = new Date(startYear, startMonth, 1);
                const pEnd = new Date(startYear, startMonth + 1, 0);
                billingPeriodInserts.push({
                    id: periodId((currentContractNum - 1) * 12 + m + 1),
                    contractId: cId,
                    periodStart: pStart,
                    periodEnd: pEnd,
                    createdAt: pStart,
                    updatedAt: pStart,
                });
            }
        }

        contractCounter++;
    }

    // --- B.2 BỔ SUNG 6 HỢP ĐỒNG ACTIVE CHO PROVIDER 26 (support@vinhomes.vn - EXTERNAL_SERVICE) ---
    // Để mỗi khách hàng có hợp đồng riêng, toàn vẹn với hóa đơn 6 tháng của Provider 26
    const p26ExtraContracts = [
        { num: 183, custNum: 101, pId: 56 },
        { num: 184, custNum: 102, pId: 55 },
        { num: 185, custNum: 103, pId: 57 },
        { num: 186, custNum: 104, pId: 56 },
        { num: 187, custNum: 105, pId: 56 },
        { num: 188, custNum: 106, pId: 55 },
    ];
    for (const extra of p26ExtraContracts) {
        const cId = contract(extra.num);
        const startDate = new Date(now.getFullYear(), now.getMonth() - 5, 1);
        const endDate = new Date(now.getFullYear(), now.getMonth() + 7, 0);
        const signedAt = new Date(now.getFullYear(), now.getMonth() - 5, 2, 9, 30, 0);
        contractInserts.push({
            id: cId,
            contractNumber: `HD-DV-${String(extra.num).padStart(4, "0")}`,
            providerId: providerId(26),
            roomId: null,
            customerId: userId(extra.custNum),
            startDate,
            endDate,
            status: "ACTIVE" as const,
            requireSignature: true,
            signedAt,
            depositAmount: 0 as any,
            termsParameters: {
                silentAcceptanceHours: 48,
                warrantyPeriodMonths: 3,
                cancellationFreeHours: 2,
                lateCancellationFee: 50000,
            },
            createdAt: startDate,
            updatedAt: signedAt,
        });
        contractServiceInserts.push({
            id: contractService(cServiceCounter++),
            contractId: cId,
            servicePriceId: priceId(extra.pId),
            quantity: "1.00" as any,
            createdAt: startDate,
        });
        for (let t = 1; t <= 12; t++) {
            contractTermInserts.push({
                id: contractTermId(cTermCounter++),
                contractId: cId,
                termId: termId(t),
                createdAt: startDate,
            });
        }
        for (let m = 0; m < 12; m++) {
            const pStart = new Date(startDate.getFullYear(), startDate.getMonth() + m, 1);
            const pEnd = new Date(startDate.getFullYear(), startDate.getMonth() + m + 1, 0);
            billingPeriodInserts.push({
                id: periodId((extra.num - 1) * 12 + m + 1),
                contractId: cId,
                periodStart: pStart,
                periodEnd: pEnd,
                createdAt: pStart,
                updatedAt: pStart,
            });
        }
    }

    // Insert Contracts theo chunks
    for (let i = 0; i < contractInserts.length; i += 50) {
        await prisma.contract.createMany({ data: contractInserts.slice(i, i + 50), skipDuplicates: true });
    }
    if (contractFileInserts.length > 0) {
        await prisma.contractFile.createMany({ data: contractFileInserts, skipDuplicates: true });
    }

    // Seed Sample ContractRevisions & TriggerExecutions
    const activeContracts = contractInserts.filter((c) => c.status === "ACTIVE").slice(0, 50);
    const revisionInserts = activeContracts.map((c, idx) => ({
        id: contractRevisionId(idx + 1),
        contractId: c.id,
        revisionNumber: 1,
        renderedPdfHash: sha256(`HASH-${c.id}`),
        signedPdfUrl: null,
        termsSnapshot: {
            depositAmount: Number((c as any).depositAmount || 0),
            termsParameters: (c as any).termsParameters || {},
            terms: activeTerms,
        },
        triggersSnapshot: { triggers: ["TRIG_PAYMENT_REMIND", "TRIG_CONTRACT_ACTIVATE", "TRIG_EXPIRY_NOTICE_30D", "TRIG_DEPOSIT_CHECK", "TRIG_CHECKIN_INSPECTION_CONFIRM", "TRIG_SILENT_ACCEPTANCE"] },
        signedAt: now,
        createdAt: now,
    }));
    await prisma.contractRevision.createMany({ data: revisionInserts, skipDuplicates: true });

    const triggerExecutionInserts = revisionInserts.slice(0, 30).map((rev, idx) => ({
        id: triggerExecutionId(idx + 1),
        triggerVersionId: triggerVersionId(2), // TRIG_CONTRACT_ACTIVATE
        contractId: rev.contractId,
        contractRevisionId: rev.id,
        executionKey: `TRIG_CONTRACT_ACTIVATE_${rev.contractId}_REV1`,
        idempotencyKey: `IDEMP_ACTIVATE_${rev.contractId}`,
        status: "SUCCEEDED" as const,
        inputSnapshot: { contractId: rev.contractId, status: "ACTIVE" },
        resultPayload: { activated: true, at: now.toISOString() },
        attemptCount: 1,
        executedAt: now,
        createdAt: now,
        updatedAt: now,
    }));
    await prisma.triggerExecution.createMany({ data: triggerExecutionInserts, skipDuplicates: true });

    for (let i = 0; i < contractServiceInserts.length; i += 100) {
        await prisma.contractService.createMany({ data: contractServiceInserts.slice(i, i + 100), skipDuplicates: true });
    }
    for (let i = 0; i < contractTermInserts.length; i += 300) {
        await prisma.contractTerm.createMany({ data: contractTermInserts.slice(i, i + 300), skipDuplicates: true });
    }
    for (let i = 0; i < billingPeriodInserts.length; i += 300) {
        await prisma.billingPeriod.createMany({ data: billingPeriodInserts.slice(i, i + 300), skipDuplicates: true });
    }

    // 4. VIOLATION RULES & CASES & ACTIONS & EVIDENCE & RESTRICTIONS & APPEALS
    await prisma.violationRule.createMany({
        data: violationRulesData.map(r => ({
            id: violationRuleId(r.id),
            name: r.name,
            description: r.desc,
            targetType: r.target,
            isActive: true,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    const caseInserts: any[] = [];
    const autoViolationTriggerExecutions: any[] = [];
    const evidenceInserts: any[] = [];
    const actionInserts: any[] = [];
    const restrictionInserts: any[] = [];
    const appealInserts: any[] = [];

    let caseCounter = 1;
    let evidenceCounter = 1;
    let actionCounter = 1;
    let restCounter = 1;
    let appealCounter = 1;

    const contractByIdMap = new Map(contractInserts.map((item) => [item.id, item]));

    // Tạo 24 vụ vi phạm thực tế gắn với các hợp đồng đang có hiệu lực (ACTIVE)
    for (let c = 1; c <= 24; c++) {
        const caseDbId = violationCaseId(caseCounter);
        const ruleIdx = ((c - 1) % 6) + 1;
        const ruleDbId = violationRuleId(ruleIdx);
        // Gắn vụ vi phạm vào hợp đồng ACTIVE (cIdx từ 5 đến 10 trong mỗi block 12 hợp đồng)
        const pBlock = Math.floor((c - 1) / 6); // 0, 1, 2, 3
        const activeOffset = 5 + ((c - 1) % 6); // 5, 6, 7, 8, 9, 10
        const relatedContractNum = pBlock * 12 + activeOffset;
        const relatedContractId = contract(relatedContractNum);
        const targetContract = contractByIdMap.get(relatedContractId)!;
        const actualCustId = targetContract.customerId;
        const actualPNum = pBlock + 1;
        const servId = serviceId((actualPNum - 1) * 3 + 1);
        const pNum = actualPNum;
        const provId = targetContract.providerId;
        const provIdentityId = userId(200 + pNum);

        // CHỈ máy tự sinh (isAutoGenerated: true) cho Rule 1 (Nợ cước) và Rule 6 (Hủy lịch hẹn sát giờ < 2h)
        // Các vi phạm hành vi thực tế (ồn ào lúc 23h, ở ghép, hỏng thiết bị, tự ý cắt điện) BẮT BUỘC isAutoGenerated: false
        const isAuto = (ruleIdx === 1 || (ruleIdx === 6 && c % 2 === 0));
        const caseOccurredAt = isAuto ? new Date(Date.now() - (c * 86400000)) : new Date(Date.now() - (c * 86400000 * 2));

        // Phân định chuẩn xác chủ thể báo cáo (reportedBy) khớp với hợp đồng:
        // Rule 1 (Nợ cước): Hệ thống phát hiện tự động
        // Rule 2 (Ồn ào sau 22h đêm): Ban quản lý tòa nhà / bảo vệ lập biên bản
        // Rule 3 (Ở ghép trái phép): Quản lý tòa nhà / Provider phát hiện
        // Rule 4, 5 (Provider vi phạm thiết bị / tự ý cắt điện): Khách hàng của chính hợp đồng báo cáo
        // Rule 6 (Hủy lịch đột xuất): Tự động hệ thống hoặc khách hàng của chính hợp đồng
        let repBy = userId(1);
        if (ruleIdx === 1) {
            repBy = userId(1);
        } else if (ruleIdx === 2 || ruleIdx === 3) {
            repBy = provIdentityId;
        } else if (ruleIdx === 4 || ruleIdx === 5) {
            repBy = actualCustId;
        } else {
            repBy = isAuto ? userId(1) : actualCustId;
        }

        // Tạo bản ghi TriggerExecution khớp đúng hợp đồng và rule nếu là vi phạm tự sinh
        let linkedExecId: string | null = null;
        if (isAuto) {
            linkedExecId = triggerExecutionId(500 + c);
            const trigCode = ruleIdx === 1 ? "TRIG_PAYMENT_CRITICAL" : "TRIG_LATE_CANCELLATION";
            const trigVerId = triggerMap.get(trigCode) || triggerVersionId(17);
            autoViolationTriggerExecutions.push({
                id: linkedExecId,
                triggerVersionId: trigVerId,
                contractId: relatedContractId,
                executionKey: `${trigCode}_${relatedContractId}_CASE_${c}`,
                idempotencyKey: `IDEMP_${trigCode}_${relatedContractId}_CASE_${c}`,
                status: "SUCCEEDED" as const,
                inputSnapshot: { contractId: relatedContractId, violationCaseId: caseDbId, ruleIdx },
                resultPayload: { autoViolationCreated: true, violationCaseId: caseDbId },
                attemptCount: 1,
                executedAt: caseOccurredAt,
                createdAt: caseOccurredAt,
                updatedAt: caseOccurredAt,
            });
        }

        // Đủ 4 trạng thái: REPORTED, RESOLVED, REJECTED, CANCELLED
        let caseStatus: "REPORTED" | "RESOLVED" | "REJECTED" | "CANCELLED" = "RESOLVED";
        if (c <= 6) caseStatus = "REPORTED";
        else if (c <= 18) caseStatus = "RESOLVED";
        else if (c <= 21) caseStatus = "REJECTED";
        else caseStatus = "CANCELLED";

        const caseDescriptions: Record<number, string> = {
            1: `Khách hàng chậm thanh toán tiền thuê và tiền điện nước quá 15 ngày kể từ ngày đến hạn ghi trên hóa đơn. Căn cứ Điểm b Khoản 2 Điều 162 Luật Nhà ở 2023 và Điều 481 Bộ luật Dân sự 2015. Hệ thống đã kích hoạt thời hạn khắc phục Cure Period 10 ngày trước khi chuyển xử lý.`,
            2: `Biên bản vi phạm an ninh trật tự số ${String(c).padStart(2, "0")}/BB-AN: Khách hàng tụ tập mở nhạc công suất lớn và hò hét sau 23h15 đêm làm ảnh hưởng giấc ngủ của cư dân lân cận. Căn cứ Điểm a Khoản 1 Điều 8 Nghị định 144/2021/NĐ-CP và Nội quy chung cư.`,
            3: `Biên bản kiểm tra tạm trú số ${String(c).padStart(2, "0")}/BB-KT: Khách hàng cho người lạ lưu trú qua đêm liên tục mà không thực hiện thông báo lưu trú với Ban quản lý và không đăng ký tạm trú với Công an phường theo Điều 30 Luật Cư trú 2020.`,
            4: `Biên bản bàn giao kiểm kê kỹ thuật: Khách hàng phản ánh máy lạnh phòng ngủ bị rò rỉ nước và ổ cắm điện bị chập cháy khi nhận phòng. Bên Cho Thuê không cử kỹ thuật viên bảo dưỡng theo cam kết tại Điều 474 Bộ luật Dân sự 2015.`,
            5: `Khách hàng khiếu nại Nhà cung cấp tự ý ngắt atomat cấp điện sinh hoạt phòng khi chưa hết thời hạn thông báo nợ cước theo hợp đồng, vi phạm Điều 477 Bộ luật Dân sự 2015 và quy định cấm cắt điện trái thẩm quyền của Luật Điện lực.`,
            6: `Đơn vị cung ứng/Khách hàng hủy đơn dọn dẹp vệ sinh trước giờ hẹn 45 phút mà không có lý do bất khả kháng, vi phạm cam kết thời hạn dịch vụ theo Điều 520 Bộ luật Dân sự 2015 và Điều 301 Luật Thương mại 2005 (áp dụng trần phạt vi phạm 8%).`,
        };
        const caseDesc = caseDescriptions[ruleIdx] || `Ghi nhận vụ việc vi phạm số ${c}: Vi phạm điều khoản hợp đồng và quy chuẩn an toàn lưu trú.`;

        caseInserts.push({
            id: caseDbId,
            violationRuleId: ruleDbId,
            contractId: relatedContractId,
            providerId: provId,
            reportedBy: repBy,
            serviceId: servId,
            status: caseStatus,
            description: caseDesc,
            isAutoGenerated: isAuto,
            triggerExecutionId: linkedExecId,
            occurredAt: caseOccurredAt,
            createdAt: now,
            updatedAt: now,
        });

        // Bằng chứng vi phạm (Violation Evidence) - Dùng ảnh thực tế từ Unsplash, không dùng domain ảo vỡ ảnh
        const sampleEvidencePhotos = [
            "https://images.unsplash.com/photo-1584622650111-993a426fbf0a?w=800",
            "https://images.unsplash.com/photo-1581578731548-c64695cc6952?w=800",
            "https://images.unsplash.com/photo-1621905251189-08b45d6a269e?w=800",
            "https://images.unsplash.com/photo-1585704032915-c3400ca199e7?w=800",
            "https://images.unsplash.com/photo-1513694203232-719a280e022f?w=800",
            "https://images.unsplash.com/photo-1521791136064-7986c2920216?w=800",
            "https://images.unsplash.com/photo-1590381105924-c72589b9ef3f?w=800",
            "https://images.unsplash.com/photo-1558002038-1055907df827?w=800",
        ];
        evidenceInserts.push({
            id: evidenceId(evidenceCounter++),
            violationCaseId: caseDbId,
            fileUrl: sampleEvidencePhotos[(c - 1) % sampleEvidencePhotos.length],
        });
        if (c % 2 === 0) {
            evidenceInserts.push({
                id: evidenceId(evidenceCounter++),
                violationCaseId: caseDbId,
                fileUrl: "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf",
            });
        }

        // Biện pháp xử lý kỷ luật nếu RESOLVED
        if (caseStatus === "RESOLVED") {
            const actDbId = actionId(actionCounter++);
            const isCustomerViolator = isAuto || ruleIdx === 1 || ruleIdx === 2 || ruleIdx === 3;
            const actionTypes: Array<"WARNING" | "FINE" | "RESTRICT" | "REQUEST_CORRECTION"> = isCustomerViolator
                ? ["WARNING", "FINE", "RESTRICT", "REQUEST_CORRECTION"]
                : ["WARNING", "FINE", "REQUEST_CORRECTION"];
            const chosenAction = actionTypes[c % actionTypes.length];

            const actionReasons: Record<string, string> = {
                WARNING: `Đã xác minh chứng cứ thực tế. Ban hành văn bản cảnh cáo và yêu cầu chấm dứt ngay hành vi vi phạm nội quy.`,
                FINE: `Vi phạm tái diễn hoặc gây tổn thất tài chính. Áp dụng mức phạt vi phạm 500.000 VNĐ (tuân thủ giới hạn trần 8% theo Điều 301 Luật Thương mại 2005).`,
                RESTRICT: `Vi phạm nghiêm trọng trật tự và quy chế lưu trú an toàn. Tạm đình chỉ quyền giao kết hợp đồng mới trong 14 ngày.`,
                REQUEST_CORRECTION: `Yêu cầu bên vi phạm thực hiện biện pháp sửa chữa khắc phục hiện trạng tài sản hoặc hoàn thành nghĩa vụ tồn đọng trong vòng 7 ngày.`,
            };

            actionInserts.push({
                id: actDbId,
                violationCaseId: caseDbId,
                performedBy: userId(1), // Admin xử lý
                actionType: chosenAction,
                reason: actionReasons[chosenAction] || `Đã xác minh đầy đủ chứng cứ. Áp dụng chế tài: ${chosenAction}.`,
                amount: chosenAction === "FINE" ? ("500000.00" as any) : null,
                createdAt: now,
            });

            // Nếu chế tài là RESTRICT và bên vi phạm là Khách hàng -> Tạo Restriction khớp đúng customerId của hợp đồng
            if (chosenAction === "RESTRICT" && isCustomerViolator) {
                restrictionInserts.push({
                    id: restrictionId(restCounter++),
                    violationActionId: actDbId,
                    providerId: provId,
                    customerId: actualCustId,
                    serviceId: null,
                    scopeType: "PLATFORM" as const,
                    reason: "Tạm khóa quyền tạo hợp đồng mới trong 14 ngày do vi phạm nội quy lưu trú.",
                    startAt: now,
                    endAt: new Date(Date.now() + 14 * 86400000),
                    createdBy: userId(1),
                    isDeleted: false,
                    createdAt: now,
                    updatedAt: now,
                });
            }

            // Tạo Khiếu nại (Appeal) cho các vụ đã xử phạt — appellantId khớp đúng bên bị xử phạt trên hợp đồng
            if (c % 2 === 0) {
                const appealStatuses: Array<"PENDING" | "APPROVED" | "REJECTED"> = ["PENDING", "APPROVED", "REJECTED"];
                const appStatus = appealStatuses[(c / 2) % 3];

                appealInserts.push({
                    id: appealId(appealCounter++),
                    violationCaseId: caseDbId,
                    appellantId: isCustomerViolator ? actualCustId : provIdentityId,
                    reviewedBy: appStatus !== "PENDING" ? userId(1) : null,
                    reason: "Tôi đã khắc phục hoàn toàn sự cố, thực hiện đầy đủ nghĩa vụ bồi thường và kính đề nghị Hội đồng giảm nhẹ mức chế tài xử lý.",
                    status: appStatus,
                    reviewedAt: appStatus !== "PENDING" ? now : null,
                    resolutionNote: appStatus === "APPROVED" ? "Hội đồng chấp thuận giải trình sau khi kiểm tra biên bản hiện trường khắc phục đạt chuẩn, quyết định dỡ bỏ biện pháp hạn chế." : (appStatus === "REJECTED" ? "Chứng cứ giải trình không đủ căn cứ pháp lý chứng minh sự kiện bất khả kháng, giữ nguyên quyết định xử lý kỷ luật." : null),
                    createdAt: now,
                    updatedAt: now,
                });
            }
        }

        caseCounter++;
    }

    // Thêm 2 vụ khiếu nại SLA / vi phạm dịch vụ cho Provider 26 (Dịch vụ Tiện ích Cư dân Vinhomes)
    const p26ContractExpiring = contract(136); // HD-DV-0136 (hết hạn trong 5 ngày)
    const p26ContractActive = contract(152); // HD-DV-0152 (đang hiệu lực)
    const p26ExpiringCust = contractByIdMap.get(p26ContractExpiring)!.customerId;
    const p26ActiveCust = contractByIdMap.get(p26ContractActive)!.customerId;

    // Vụ 25: Rule 6 (Hủy lịch đột xuất / Vi phạm thời hạn cung cấp dịch vụ) trên hợp đồng HD-DV-0136
    const case25Id = violationCaseId(25);
    caseInserts.push({
        id: case25Id,
        violationRuleId: violationRuleId(6),
        contractId: p26ContractExpiring,
        providerId: providerId(26),
        reportedBy: p26ExpiringCust,
        serviceId: serviceId(56),
        status: "REPORTED" as const,
        description: "Khách hàng phản ánh: Nhân viên vệ sinh tự ý hủy lịch dọn dẹp định kỳ trước giờ hẹn 35 phút vào sáng Chủ Nhật khiến gia đình không kịp chuẩn bị tiếp khách. Căn cứ cam kết SLA và Điều 520 Bộ luật Dân sự 2015. Đề nghị Provider giải trình, xin lỗi và xếp lịch dọn bù miễn phí.",
        isAutoGenerated: false,
        triggerExecutionId: null,
        occurredAt: new Date(Date.now() - 2 * 86400000),
        createdAt: now,
        updatedAt: now,
    });
    evidenceInserts.push({
        id: evidenceId(evidenceCounter++),
        violationCaseId: case25Id,
        fileUrl: "https://images.unsplash.com/photo-1584622650111-993a426fbf0a?w=800",
    });

    // Vụ 26: Rule 4 (Sự cố trang thiết bị / Hư hỏng phụ kiện khi thi công dịch vụ) trên hợp đồng HD-DV-0152
    const case26Id = violationCaseId(26);
    caseInserts.push({
        id: case26Id,
        violationRuleId: violationRuleId(4),
        contractId: p26ContractActive,
        providerId: providerId(26),
        reportedBy: p26ActiveCust,
        serviceId: serviceId(56),
        status: "REPORTED" as const,
        description: "Biên bản sự cố thi công: Nhân viên giặt rèm làm nứt gãy phụ kiện thanh treo rèm thông minh phòng khách. Khách hàng đã lập biên bản tại chỗ yêu cầu đơn vị dịch vụ chịu chi phí thay mới phụ kiện chính hãng.",
        isAutoGenerated: false,
        triggerExecutionId: null,
        occurredAt: new Date(Date.now() - 4 * 86400000),
        createdAt: now,
        updatedAt: now,
    });
    evidenceInserts.push({
        id: evidenceId(evidenceCounter++),
        violationCaseId: case26Id,
        fileUrl: "https://images.unsplash.com/photo-1621905251189-08b45d6a269e?w=800",
    });

    // Vụ 28: Liên kết với LegalHold RELEASED trên contract(12) (Provider 1)
    const c12 = contractByIdMap.get(contract(12))!;
    caseInserts.push({
        id: violationCaseId(28),
        violationRuleId: violationRuleId(2),
        contractId: c12.id,
        providerId: c12.providerId,
        reportedBy: userId(201),
        serviceId: serviceId(1),
        status: "RESOLVED" as const,
        description: "Tranh chấp hoàn trả hiện trạng khi thanh lý hợp đồng HD-2026-0012 (đã hòa giải xong).",
        isAutoGenerated: false,
        triggerExecutionId: null,
        occurredAt: new Date(Date.now() - 120 * 86400000),
        createdAt: now,
        updatedAt: now,
    });

    // Vụ 29: Liên kết với Restriction hết hạn (restrictionId(900)) trên contract(11) (Provider 1)
    const c11 = contractByIdMap.get(contract(11))!;
    caseInserts.push({
        id: violationCaseId(29),
        violationRuleId: violationRuleId(2),
        contractId: c11.id,
        providerId: c11.providerId,
        reportedBy: userId(201),
        serviceId: serviceId(1),
        status: "RESOLVED" as const,
        description: "Vi phạm nội quy khu căn hộ trên hợp đồng HD-2026-0011 (đã xử phạt tạm khóa 14 ngày và đã hết hạn).",
        isAutoGenerated: false,
        triggerExecutionId: null,
        occurredAt: new Date(Date.now() - 16 * 86400000),
        createdAt: now,
        updatedAt: now,
    });
    actionInserts.push({
        id: actionId(900),
        violationCaseId: violationCaseId(29),
        performedBy: userId(1),
        actionType: "RESTRICT" as const,
        reason: "Tạm khóa 14 ngày do vi phạm nội quy khu dân cư.",
        amount: null,
        createdAt: new Date(Date.now() - 16 * 86400000),
    });

    // Vụ 30: Liên kết với hóa đơn phạt INV-PEN-DEMO001 (400,000đ) trên contract(6)
    const c6 = contractByIdMap.get(contract(6))!;
    caseInserts.push({
        id: violationCaseId(30),
        violationRuleId: violationRuleId(1),
        contractId: c6.id,
        providerId: c6.providerId,
        reportedBy: userId(1),
        serviceId: serviceId(1),
        status: "RESOLVED" as const,
        description: "Phạt vi phạm chậm thanh toán kỳ trước trên hợp đồng HD-2026-0006 (khớp hóa đơn phạt INV-PEN-DEMO001).",
        isAutoGenerated: false,
        triggerExecutionId: null,
        occurredAt: new Date(Date.now() - 5 * 86400000),
        createdAt: now,
        updatedAt: now,
    });
    actionInserts.push({
        id: actionId(901),
        violationCaseId: violationCaseId(30),
        performedBy: userId(1),
        actionType: "FINE" as const,
        reason: "Áp dụng khoản phạt 400.000 VNĐ tuân thủ trần 8% theo Điều 301 Luật Thương mại 2005.",
        amount: "400000.00" as any,
        createdAt: new Date(Date.now() - 5 * 86400000),
    });

    if (autoViolationTriggerExecutions.length > 0) {
        await prisma.triggerExecution.createMany({ data: autoViolationTriggerExecutions, skipDuplicates: true });
    }
    await prisma.violationCase.createMany({ data: caseInserts, skipDuplicates: true });
    await prisma.violationEvidence.createMany({ data: evidenceInserts, skipDuplicates: true });
    await prisma.violationAction.createMany({ data: actionInserts, skipDuplicates: true });
    await prisma.restriction.createMany({ data: restrictionInserts, skipDuplicates: true });
    await prisma.violationAppeal.createMany({ data: appealInserts, skipDuplicates: true });

    // =========================================================================
    // 5. BỔ SUNG ĐẦY ĐỦ KỊCH BẢN 29 TRIGGERS, PHƯƠNG ÁN A, LEGAL HOLD, SAGA & OUTBOX/INBOX
    // =========================================================================
    console.log("    -> Đang bổ sung kịch bản Triggers, LegalHold, Phương án A, Saga & Outbox/Inbox...");

    const daysMs = 86400000;
    const hoursMs = 3600000;
    const minsMs = 60000;
    const monthsAgo = (m: number) => {
        const d = new Date(now);
        d.setMonth(d.getMonth() - m);
        return d;
    };

    const scenarioContracts = [
        // 169: TRIG_PREPAYMENT_EXPIRY (PENDING_PAYMENT ngoài > 2h5m)
        { num: 169, code: "HD-TRIG-PREPAY-169", providerNum: 11, custNum: 101, roomNum: null, status: "PENDING_PAYMENT" as const, requireSig: true, start: new Date(now.getTime() - 3 * hoursMs), end: new Date(now.getTime() + 30 * daysMs), signedAt: new Date(now.getTime() - 3 * hoursMs), paused: false, deposit: 0, updatedAt: new Date(now.getTime() - 3 * hoursMs), fileNum: null },
        // 170: TRIG_SIGN_EXPIRY 48h reminder
        { num: 170, code: "HD-TRIG-SIGN48H-170", providerNum: 1, custNum: 102, roomNum: 34, status: "PENDING_SIGNATURE" as const, requireSig: true, start: new Date(now.getTime() - 52 * hoursMs), end: new Date(now.getTime() + 365 * daysMs), signedAt: null, paused: false, deposit: 4000000, updatedAt: new Date(now.getTime() - 52 * hoursMs), fileNum: 170 },
        // 171: TRIG_SIGN_EXPIRY >7d auto-cancel
        { num: 171, code: "HD-TRIG-SIGN7D-171", providerNum: 1, custNum: 103, roomNum: 35, status: "PENDING_SIGNATURE" as const, requireSig: true, start: new Date(now.getTime() - 8 * daysMs), end: new Date(now.getTime() + 365 * daysMs), signedAt: null, paused: false, deposit: 4000000, updatedAt: new Date(now.getTime() - 8 * daysMs), fileNum: 171 },
        // 172: TRIG_APPOINTMENT_REMIND 2h
        { num: 172, code: "HD-TRIG-APPT2H-172", providerNum: 12, custNum: 104, roomNum: null, status: "ACTIVE" as const, requireSig: true, start: new Date(now.getTime() + 90 * minsMs), end: new Date(now.getTime() + 30 * daysMs), signedAt: new Date(now.getTime() - 1 * daysMs), paused: false, deposit: 0, updatedAt: now, fileNum: null },
        // 173: TRIG_APPOINTMENT_REMIND 24h
        { num: 173, code: "HD-TRIG-APPT24H-173", providerNum: 12, custNum: 105, roomNum: null, status: "ACTIVE" as const, requireSig: true, start: new Date(now.getTime() + 18 * hoursMs), end: new Date(now.getTime() + 30 * daysMs), signedAt: new Date(now.getTime() - 2 * daysMs), paused: false, deposit: 0, updatedAt: now, fileNum: null },
        // 174: TRIG_EXPIRY_NOTICE_30D
        { num: 174, code: "HD-TRIG-EXP30D-174", providerNum: 1, custNum: 104, roomNum: 36, status: "ACTIVE" as const, requireSig: true, start: monthsAgo(11), end: new Date(now.getTime() + 30 * daysMs), signedAt: monthsAgo(11), paused: false, deposit: 5000000, updatedAt: now, fileNum: 174 },
        // 175: TRIG_EXPIRY_NOTICE_7D
        { num: 175, code: "HD-TRIG-EXP7D-175", providerNum: 1, custNum: 105, roomNum: 37, status: "ACTIVE" as const, requireSig: true, start: monthsAgo(12), end: new Date(now.getTime() + 7 * daysMs), signedAt: monthsAgo(12), paused: false, deposit: 5000000, updatedAt: now, fileNum: 175 },
        // 176: TRIG_CONTRACT_EXPIRE (vừa quá endDate hôm qua nhưng status vẫn ACTIVE chờ quét)
        { num: 176, code: "HD-TRIG-EXPDUE-176", providerNum: 2, custNum: 106, roomNum: 74, status: "ACTIVE" as const, requireSig: true, start: monthsAgo(12), end: new Date(now.getTime() - 1 * daysMs), signedAt: monthsAgo(12), paused: false, deposit: 3000000, updatedAt: now, fileNum: 176 },
        // 177: TRIG_DEPOSIT_REFUND_DUE (EXPIRED 16 ngày + có cọc)
        { num: 177, code: "HD-TRIG-DEPREF-177", providerNum: 2, custNum: 107, roomNum: 75, status: "EXPIRED" as const, requireSig: true, start: monthsAgo(13), end: new Date(now.getTime() - 16 * daysMs), signedAt: monthsAgo(13), paused: false, deposit: 5000000, updatedAt: new Date(now.getTime() - 16 * daysMs), fileNum: 177 },
        // 178: TRIG_POST_EXPIRY_GRACE (EXPIRED 35 ngày)
        { num: 178, code: "HD-TRIG-GRACE30-178", providerNum: 3, custNum: 108, roomNum: 114, status: "EXPIRED" as const, requireSig: true, start: monthsAgo(14), end: new Date(now.getTime() - 35 * daysMs), signedAt: monthsAgo(14), paused: false, deposit: 5000000, updatedAt: new Date(now.getTime() - 35 * daysMs), fileNum: 178 },
        // 179: TRIG_PII_RETENTION_PURGE CLEAN TARGET (> 12 tháng, 0 LegalHold, customerId = userId(161) đã ẩn danh mẫu)
        { num: 179, code: "HD-TRIG-PIICLEAN-179", providerNum: 3, custNum: 161, roomNum: 115, status: "TERMINATED" as const, requireSig: true, start: monthsAgo(20), end: monthsAgo(13), signedAt: monthsAgo(20), paused: false, deposit: 0, updatedAt: monthsAgo(13), fileNum: 179 },
        // 180: TRIG_PII_RETENTION_PURGE BLOCKED BY LEGAL HOLD (> 12 tháng nhưng có LegalHold ACTIVE)
        { num: 180, code: "HD-TRIG-PIIHOLD-180", providerNum: 4, custNum: 109, roomNum: 154, status: "TERMINATED" as const, requireSig: true, start: monthsAgo(20), end: monthsAgo(13), signedAt: monthsAgo(20), paused: false, deposit: 4000000, updatedAt: monthsAgo(13), fileNum: 180 },
        // 181: Phương án A TRIG_INTEGRITY_TAMPER (Đã đóng băng + chờ ADMIN_SECURITY_UNLOCK)
        { num: 181, code: "HD-TAMPER-FROZEN-181", providerNum: 1, custNum: 110, roomNum: 38, status: "ACTIVE" as const, requireSig: true, start: monthsAgo(2), end: new Date(now.getTime() + 300 * daysMs), signedAt: monthsAgo(2), paused: true, deposit: 6000000, updatedAt: now, fileNum: 181, tamperFile: true },
        // 182: Phương án A TRIG_INTEGRITY_TAMPER (Hash file lệch Revision hash để daily scanner phát hiện live)
        { num: 182, code: "HD-TAMPER-LIVE-182", providerNum: 1, custNum: 111, roomNum: 39, status: "ACTIVE" as const, requireSig: true, start: monthsAgo(2), end: new Date(now.getTime() + 300 * daysMs), signedAt: monthsAgo(2), paused: false, deposit: 6000000, updatedAt: now, fileNum: 182, tamperFile: true },
        // Saga kịch bản từ tooling/seed-saga.ts (991, 992, 995) — signedAt = null trên PENDING_PAYMENT để cron 2h không tự hủy trước khi test tay
        { num: 991, code: "HD-SAGA-ACTIVATE-001", providerNum: 1, custNum: 101, roomNum: 31, status: "PENDING_PAYMENT" as const, requireSig: false, start: new Date("2026-02-01"), end: new Date("2027-01-31"), signedAt: null, paused: false, deposit: 0, createdAt: now, updatedAt: now, fileNum: null },
        { num: 992, code: "HD-SAGA-CANCEL-002", providerNum: 1, custNum: 102, roomNum: 32, status: "PENDING_SIGNATURE" as const, requireSig: false, start: new Date("2026-03-01"), end: new Date("2027-02-28"), signedAt: null, paused: false, deposit: 0, createdAt: now, updatedAt: now, fileNum: null },
        { num: 995, code: "HD-SAGA-FAIL-SIGN-005", providerNum: 1, custNum: 103, roomNum: 33, status: "PENDING_PAYMENT" as const, requireSig: true, start: new Date("2026-03-01"), end: new Date("2027-02-28"), signedAt: null, paused: false, deposit: 0, createdAt: now, updatedAt: now, fileNum: null },
    ];

    const scContractInserts: any[] = [];
    const scServiceInserts: any[] = [];
    const scTermInserts: any[] = [];
    const scPeriodInserts: any[] = [];
    const scFileInserts: any[] = [];
    const scRevisionInserts: any[] = [];

    for (const sc of scenarioContracts) {
        const cId = contract(sc.num);
        const resolvedServicePriceId = sc.roomNum ? priceId(((sc.providerNum - 1) * 3) + 1) : priceId(sc.providerNum === 12 ? 33 : 31);

        scContractInserts.push({
            id: cId,
            contractNumber: sc.code,
            providerId: providerId(sc.providerNum),
            roomId: sc.roomNum ? roomId(sc.roomNum) : null,
            customerId: userId(sc.custNum),
            startDate: sc.start,
            endDate: sc.end,
            status: sc.status,
            requireSignature: sc.requireSig,
            signedAt: sc.signedAt,
            isExecutionPaused: sc.paused,
            depositAmount: sc.deposit as any,
            termsParameters: {
                depositRefundDays: 15,
                meterBillingDay: 25,
                paymentDueDays: 5,
                curePeriodDays: 10,
                silentAcceptanceHours: 48,
            },
            revision: 1,
            createdAt: (sc as any).createdAt ?? sc.start,
            updatedAt: sc.updatedAt,
        });

        scServiceInserts.push({
            id: contractService(sc.num * 10),
            contractId: cId,
            servicePriceId: resolvedServicePriceId,
            quantity: "1.00" as any,
            createdAt: sc.start,
        });

        for (let t = 1; t <= 12; t++) {
            scTermInserts.push({
                id: contractTermId(cTermCounter++),
                contractId: cId,
                termId: termId(t),
                createdAt: sc.start,
            });
        }

        if (sc.status === "ACTIVE" || sc.status === "EXPIRED" || sc.status === "TERMINATED") {
            for (let m = 0; m < 12; m++) {
                const pStart = new Date(sc.start.getFullYear(), sc.start.getMonth() + m, 1);
                const pEnd = new Date(sc.start.getFullYear(), sc.start.getMonth() + m + 1, 0);
                scPeriodInserts.push({
                    id: periodId((sc.num - 1) * 12 + m + 1),
                    contractId: cId,
                    periodStart: pStart,
                    periodEnd: pEnd,
                    createdAt: pStart,
                    updatedAt: pStart,
                });
            }
        }

        if (sc.fileNum) {
            const expectedHash = sha256(`HASH-${cId}`);
            const actualHash = (sc as any).tamperFile ? sha256(`TAMPERED-FILE-${cId}`) : expectedHash;
            scFileInserts.push({
                id: fileId(sc.fileNum),
                contractId: cId,
                // Dùng domain .local để reconcileBrokenContractFiles() lúc startup không tự động render đè làm mất mẫu tamper
                pdfUrl: `https://cdn.servicehub.local/seed-contracts/${sc.code}.pdf`,
                hashContract: actualHash,
            });

            if (sc.status === "ACTIVE" || sc.status === "EXPIRED" || sc.status === "TERMINATED") {
                scRevisionInserts.push({
                    id: contractRevisionId(sc.fileNum),
                    contractId: cId,
                    revisionNumber: 1,
                    renderedPdfHash: expectedHash,
                    signedPdfUrl: `https://storage.servicehub.vn/contracts/${sc.code}-signed.pdf`,
                    termsSnapshot: { depositAmount: sc.deposit, terms: activeTerms },
                    triggersSnapshot: { triggers: ["TRIG_CONTRACT_ACTIVATE", "TRIG_INTEGRITY_TAMPER", "TRIG_PII_RETENTION_PURGE"] },
                    signedAt: sc.signedAt || sc.start,
                    createdAt: sc.start,
                });
            }
        }
    }

    await prisma.contract.createMany({ data: scContractInserts, skipDuplicates: true });
    await Promise.all([
        prisma.contractService.createMany({ data: scServiceInserts, skipDuplicates: true }),
        prisma.contractTerm.createMany({ data: scTermInserts, skipDuplicates: true }),
        prisma.billingPeriod.createMany({ data: scPeriodInserts, skipDuplicates: true }),
        scFileInserts.length > 0 ? prisma.contractFile.createMany({ data: scFileInserts, skipDuplicates: true }) : Promise.resolve(),
        scRevisionInserts.length > 0 ? prisma.contractRevision.createMany({ data: scRevisionInserts, skipDuplicates: true }) : Promise.resolve(),
    ]);

    // Vụ 27: Liên kết với LegalHold ACTIVE trên contract(180) (Provider 4, customer userId(109))
    await prisma.violationCase.create({
        data: {
            id: violationCaseId(27),
            violationRuleId: violationRuleId(1),
            contractId: contract(180),
            providerId: providerId(4),
            reportedBy: userId(109),
            serviceId: serviceId(10),
            status: "REPORTED",
            description: "Tranh chấp hoàn trả tiền cọc và chi phí khắc phục hư hại trên hợp đồng HD-TRIG-PIIHOLD-180 (đang áp dụng LegalHold).",
            isAutoGenerated: false,
            occurredAt: monthsAgo(2),
            createdAt: monthsAgo(2),
            updatedAt: now,
        },
    });

    // LegalHold: 1 ACTIVE (chặn TRIG_PII_RETENTION_PURGE trên Contract 180) + 1 RELEASED (Contract 12)
    await prisma.legalHold.createMany({
        data: [
            {
                id: legalHoldId(1),
                contractId: contract(180),
                violationCaseId: violationCaseId(27),
                reason: "Bảo lưu chứng cứ phục vụ khiếu nại tiền cọc & tranh chấp bồi thường thiệt hại tại Tòa án.",
                issuedBy: userId(1),
                status: "ACTIVE",
                createdAt: monthsAgo(2),
            },
            {
                id: legalHoldId(2),
                contractId: contract(12),
                violationCaseId: violationCaseId(28),
                reason: "Vụ việc đã hòa giải xong và các bên xác nhận giải tỏa bảo lưu chứng cứ.",
                issuedBy: userId(1),
                status: "RELEASED",
                createdAt: monthsAgo(4),
                releasedAt: monthsAgo(1),
            },
        ],
        skipDuplicates: true,
    });

    // Restriction đã hết hạn endAt để TRIG_RESTRICTION_AUTO_LIFT quét gỡ tự động (khớp Contract 11 - Provider 1 - userId(111))
    await prisma.restriction.createMany({
        data: [
            {
                id: restrictionId(900),
                violationActionId: actionId(900),
                providerId: providerId(1),
                customerId: userId(111),
                scopeType: "PLATFORM",
                reason: "Lệnh hạn chế 14 ngày đã hết hiệu lực - chờ TRIG_RESTRICTION_AUTO_LIFT gỡ bỏ.",
                startAt: new Date(now.getTime() - 16 * daysMs),
                endAt: new Date(now.getTime() - 2 * daysMs),
                createdBy: userId(1),
                isDeleted: false,
                createdAt: new Date(now.getTime() - 16 * daysMs),
                updatedAt: now,
            },
        ],
        skipDuplicates: true,
    });

    // TriggerExecution đa trạng thái (SCHEDULED, AWAITING_APPROVAL, PAUSED_DISPUTE, FAILED_RETRYABLE, FAILED_FINAL)
    await prisma.triggerExecution.createMany({
        data: [
            {
                id: triggerExecutionId(901),
                triggerVersionId: triggerVersionId(29), // TRIG_INTEGRITY_TAMPER
                contractId: contract(181),
                contractRevisionId: contractRevisionId(181),
                executionKey: `TRIG_INTEGRITY_TAMPER_${contract(181)}_SEED`,
                idempotencyKey: `IDEMP_TAMPER_${contract(181)}`,
                status: "AWAITING_APPROVAL",
                inputSnapshot: { revisionNumber: 1, expectedPdfHash: sha256(`HASH-${contract(181)}`), actualPdfHash: sha256(`TAMPERED-FILE-${contract(181)}`) },
                resultPayload: { matched: true, matches: false, isExecutionPaused: true, requiresApproval: true, humanGateType: "ADMIN_SECURITY_UNLOCK" },
                attemptCount: 1,
                executedAt: new Date(now.getTime() - 3600000),
                createdAt: new Date(now.getTime() - 3600000),
                updatedAt: new Date(now.getTime() - 3600000),
            },
            {
                id: triggerExecutionId(902),
                triggerVersionId: triggerVersionId(17), // TRIG_PAYMENT_CRITICAL
                contractId: contract(5),
                executionKey: `TRIG_PAYMENT_CRITICAL_${contract(5)}_SEED`,
                idempotencyKey: `IDEMP_PAY_CRIT_${contract(5)}`,
                status: "AWAITING_APPROVAL",
                inputSnapshot: { daysOverdue: 16, debtAmount: 16000000 },
                resultPayload: { matched: true, requiresApproval: true, reason: "Khách hàng nợ quá hạn >= 15 ngày." },
                attemptCount: 1,
                executedAt: new Date(now.getTime() - 7200000),
                createdAt: new Date(now.getTime() - 7200000),
                updatedAt: new Date(now.getTime() - 7200000),
            },
            {
                id: triggerExecutionId(903),
                triggerVersionId: triggerVersionId(14), // TRIG_PAYMENT_REMIND
                contractId: contract(174),
                executionKey: `TRIG_PAYMENT_REMIND_${contract(174)}_SEED`,
                idempotencyKey: `IDEMP_PAY_REM_${contract(174)}`,
                status: "SCHEDULED",
                inputSnapshot: { daysUntilDue: 3 },
                nextAttemptAt: new Date(now.getTime() + 3600000),
                attemptCount: 0,
                createdAt: now,
                updatedAt: now,
            },
            {
                id: triggerExecutionId(904),
                triggerVersionId: triggerVersionId(20), // TRIG_CONTRACT_EXPIRE
                contractId: contract(176),
                executionKey: `TRIG_CONTRACT_EXPIRE_${contract(176)}_PAUSED`,
                idempotencyKey: `IDEMP_EXPIRE_${contract(176)}_PAUSED`,
                status: "PAUSED_DISPUTE",
                inputSnapshot: { reason: "Đang tạm hoãn do có phản ánh vi phạm" },
                attemptCount: 0,
                createdAt: new Date(now.getTime() - 86400000),
                updatedAt: now,
            },
            {
                id: triggerExecutionId(905),
                triggerVersionId: triggerVersionId(12), // TRIG_METER_SPIKE_ALERT
                contractId: contract(5),
                executionKey: `TRIG_METER_SPIKE_ALERT_${contract(5)}_RETRY`,
                idempotencyKey: `IDEMP_SPIKE_${contract(5)}_RETRY`,
                status: "FAILED_RETRYABLE",
                inputSnapshot: { ratioPercent: 475 },
                resultPayload: { errorMessage: "Transient broker timeout" },
                attemptCount: 1,
                nextAttemptAt: new Date(now.getTime() + 60000),
                createdAt: new Date(now.getTime() - 120000),
                updatedAt: now,
            },
        ],
        skipDuplicates: true,
    });

    // Outbox & Inbox mẫu trong contract-service (tích hợp từ seed-saga.ts)
    const hmacSecret = process.env.CONTRACT_SERVICE_SECRET;
    if (!hmacSecret) throw new Error('CONTRACT_SERVICE_SECRET is required to sign seeded Contract outbox rows.');
    const contractOutboxPayload = { contractId: contract(181), contractNumber: "HD-TAMPER-FROZEN-181", severity: "CRITICAL" };
    const cPayloadHash = sha256(JSON.stringify(contractOutboxPayload));
    await prisma.outboxMessage.create({
        data: {
            id: "90000000-0000-4000-8000-000000000501",
            messageKind: "EVENT",
            messageType: "security.integrity_tamper_detected.v1",
            source: "urn:servicehub:contract-service",
            subject: triggerExecutionId(901),
            orderingKey: contract(181),
            aggregateType: "Contract",
            aggregateId: contract(181),
            aggregateRevision: 1,
            payload: contractOutboxPayload,
            rowSignature: crypto.createHmac("sha256", hmacSecret).update(`security.integrity_tamper_detected.v1:${contract(181)}:1:${cPayloadHash}:${now.toISOString()}`).digest("hex"),
            correlationId: "90000000-0000-4000-8000-000000000501",
            status: "PUBLISHED",
            publishAttemptCount: 1,
            occurredAt: now,
            publishedAt: now,
        },
    });

    await prisma.inboxMessage.create({
        data: {
            consumerName: "contract-invoice-paid-consumer",
            source: "urn:servicehub:billing-service",
            messageId: "90000000-0000-4000-8000-000000000010",
            messageKind: "EVENT",
            messageType: "billing.invoice_paid.v1",
            aggregateType: "Contract",
            aggregateId: contract(991),
            payloadHash: sha256(JSON.stringify({ invoiceId: "83000000-0000-4000-8000-000000000991", contractId: contract(991) })),
            status: "PROCESSED",
            receivedAt: new Date(now.getTime() - 3600000),
            processedAt: new Date(now.getTime() - 3599000),
        },
    });

    // =========================================================================
    // 6. BỔ SUNG DỮ LIỆU TEST ĐẦY ĐỦ CHO SH-AI-CONTRACT-DISPUTE-COPILOT (SH-AI-DISPUTE-01)
    // =========================================================================
    console.log("    -> Đang bổ sung bộ test case AI Dispute Pre-Adjudication & Contract Q&A...");

    const parsedCloudFromUrl = (process.env.CLOUDINARY_URL || "").match(/@([a-zA-Z0-9_-]+)(?:\/|$)/)?.[1];
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME || parsedCloudFromUrl || "servicehub-demo";
    const aiLongFiller =
        "Hai bên cam kết thực hiện đúng nghĩa vụ bàn giao, nghiệm thu, bảo trì trang thiết bị kỹ thuật, tuân thủ quy chuẩn PCCC, thanh toán định kỳ đúng hạn qua cổng thanh toán điện tử ServiceHub và lưu trữ đầy đủ biên bản đối soát làm chứng cứ giải quyết khiếu nại theo quy định pháp luật Việt Nam hiện hành. ".repeat(12);

    const longContractSections = [
        { heading: "Điều 1. Căn cứ pháp lý và phạm vi áp dụng", body: `Áp dụng Bộ luật Dân sự 2015, Luật Nhà ở 2023 và Luật Thương mại 2005 cho giao dịch thương mại. ${aiLongFiller}` },
        { heading: "Điều 2. Đối tượng hợp đồng và hiện trạng bàn giao", body: `Bên A bàn giao căn hộ thương mại kèm danh mục nội thất đầy đủ cho Bên B sử dụng đúng mục đích. ${aiLongFiller}` },
        { heading: "Điều 3. Giá thuê, thanh toán định kỳ và công nợ", body: `Giá dịch vụ cố định 12.000.000 VNĐ/tháng, thanh toán từ ngày 01 đến ngày 05 hàng tháng. Chậm thanh toán quá 15 ngày sẽ kích hoạt xử lý theo Điều 10. ${aiLongFiller}` },
        { heading: "Điều 4. Tiền đặt cọc bảo đảm và hoàn trả cọc", body: `Bên B đặt cọc 24.000.000 VNĐ bảo đảm thực hiện hợp đồng; hoàn trả trong 15 ngày làm việc sau thanh lý nếu không có khấu trừ theo Phụ lục A. ${aiLongFiller}` },
        { heading: "Điều 5. Cam kết thời gian phản hồi sự cố khẩn cấp (SLA 2 giờ)", body: `Bên A có nghĩa vụ cử nhân viên kỹ thuật xử lý sự cố điện nước khẩn cấp trong vòng 02 giờ kể từ khi nhận thông báo trên hệ thống. Nếu chậm trễ gây thiệt hại sẽ áp dụng bồi thường theo Điều 10 và Phụ lục A. ${aiLongFiller}` },
        { heading: "Điều 6. Bảo quản tài sản và quy định thay đổi màu sơn phòng", body: `Bên B không được tự ý sửa chữa, thay đổi màu sơn, khoan đục tường hoặc thay đổi kết cấu phòng khi chưa có văn bản đồng ý của Bên A. Mọi chi phí khôi phục nguyên trạng áp dụng theo Phụ lục A. ${aiLongFiller}` },
        { heading: "Điều 7. Trật tự an toàn PCCC và đăng ký lưu trú", body: `Tuân thủ quy định PCCC, không gây tiếng ồn sau 22h00, khai báo tạm trú đầy đủ. ${aiLongFiller}` },
        { heading: "Điều 8. Bảo vệ dữ liệu cá nhân theo Nghị định 13/2023/NĐ-CP", body: `Bảo mật thông tin CCCD, số điện thoại, số tài khoản ngân hàng của các bên tham gia hợp đồng. ${aiLongFiller}` },
        { heading: "Điều 9. Sự kiện bất khả kháng và miễn trừ trách nhiệm", body: `Thiên tai, dịch bệnh, hỏa hoạn khách quan hoặc quyết định cơ quan nhà nước là sự kiện bất khả kháng được miễn trừ trách nhiệm chậm thực hiện nghĩa vụ. ${aiLongFiller}` },
        { heading: "Điều 10. Đơn phương chấm dứt và Trần phạt vi phạm 8% B2B", body: `Bên muốn đơn phương chấm dứt hợp đồng trước hạn phải thông báo trước 30 ngày bằng văn bản. Tổng mức phạt vi phạm B2B không vượt quá 8% giá trị phần nghĩa vụ hợp đồng bị vi phạm theo Điều 301 Luật Thương mại 2005.` },
        { heading: "Điều 11. Cơ chế hòa giải và thời hạn khắc phục (Cure Period)", body: `Thời hạn khắc phục vi phạm (Cure Period) là 10 ngày trước khi áp dụng chế tài trên diễn đàn hòa giải 3 bên ServiceHub. ${aiLongFiller}` },
        { heading: "Phụ lục A. Biểu phí khôi phục nguyên trạng và bồi thường SLA", body: `1. Sơn lại tường về màu nguyên bản: tối đa 1.500.000 VNĐ/phòng. 2. Chậm xử lý sự cố SLA quá 02 giờ: giảm trừ/hoàn trả tối đa 500.000 VNĐ/sự cố có chứng từ. 3. Hư hỏng khóa từ: 2.000.000 VNĐ.` },
    ];

    const aiContracts = [
        {
            num: 201,
            code: "HD-AI-LONG-0201",
            providerNum: 1,
            custNum: 101,
            roomNum: 40,
            deposit: 24000000,
            monthlyPrice: 12000000,
            isB2B: true,
            servicePriceIdx: 1,
            sections: longContractSections,
        },
        {
            num: 202,
            code: "HD-AI-B2B-0202",
            providerNum: 1,
            custNum: 101,
            roomNum: 39,
            deposit: 20000000,
            monthlyPrice: 10000000,
            isB2B: true,
            servicePriceIdx: 1,
            sections: [
                { heading: "Điều 3. Giá thuê và thanh toán", body: "Giá dịch vụ 10.000.000 VNĐ/tháng, thanh toán từ ngày 01 đến ngày 05 hàng tháng." },
                { heading: "Điều 5, Khoản 2. Cam kết thời gian phản hồi sự cố khẩn cấp (SLA)", body: "Bên A có nghĩa vụ cử nhân viên kỹ thuật xử lý sự cố rò rỉ nước, chập điện khẩn cấp trong vòng 02 giờ kể từ khi tiếp nhận phản ánh." },
                { heading: "Điều 6. Bảo quản phòng và màu sơn", body: "Bên B không được tự ý thay đổi màu sơn hoặc cải tạo kết cấu phòng khi chưa được Bên A chấp thuận bằng văn bản." },
                { heading: "Điều 10. Trần phạt vi phạm hợp đồng B2B", body: "Mức phạt vi phạm do hai bên thỏa thuận tối đa 8% giá trị phần nghĩa vụ bị vi phạm theo Điều 301 Luật Thương mại 2005." },
                { heading: "Phụ lục A. Biểu phí bồi thường sự cố SLA & công nợ", body: "Chậm xử lý sự cố rò rỉ nước quá 02 giờ hoàn trả tối đa 400.000 VNĐ/sự cố; chậm thanh toán quá 15 ngày áp dụng phạt không quá trần 8%." },
            ],
        },
        {
            num: 203,
            code: "HD-AI-B2C-0203",
            providerNum: 1,
            custNum: 102,
            roomNum: 38,
            deposit: 6000000,
            monthlyPrice: 6000000,
            isB2B: false,
            servicePriceIdx: 1,
            sections: [
                { heading: "Điều 4. Tiền đặt cọc B2C", body: "Tiền đặt cọc bảo đảm 6.000.000 VNĐ, hoàn trả trong 15 ngày sau thanh lý." },
                { heading: "Điều 5. Bảo quản tài sản phòng ở", body: "Bên B có nghĩa vụ bảo quản trang thiết bị và không tự ý thay đổi màu sơn tường phòng." },
                { heading: "Điều 10. Bảo vệ người tiêu dùng B2C", body: "Mọi quyết định xử phạt hợp đồng người tiêu dùng phải qua đối chất và phê duyệt của Quản trị viên theo Điều 25 Luật Bảo vệ quyền lợi NTD 2023." },
            ],
        },
        {
            num: 204,
            code: "HD-AI-NOVAL-0204",
            providerNum: 1,
            custNum: 103,
            roomNum: 37,
            deposit: null as number | null,
            monthlyPrice: null as number | null,
            isB2B: true,
            servicePriceIdx: null as number | null,
            sections: [
                { heading: "Điều 1. Thỏa thuận khung dịch vụ", body: "Hợp đồng khung chưa chốt đơn giá kỳ dịch vụ hàng tháng, mọi phát sinh chi phí căn cứ thỏa thuận bổ sung." },
                { heading: "Điều 10. Giải quyết tranh chấp", body: "Các bên trao đổi trên diễn đàn hòa giải ServiceHub trước khi áp dụng chế tài." },
            ],
        },
    ];

    for (const ac of aiContracts) {
        const cId = contract(ac.num);
        const startDate = monthsAgo(3);
        const endDate = new Date(now.getTime() + 270 * daysMs);
        await prisma.contract.create({
            data: {
                id: cId,
                contractNumber: ac.code,
                providerId: providerId(ac.providerNum),
                roomId: roomId(ac.roomNum),
                customerId: userId(ac.custNum),
                startDate,
                endDate,
                status: "ACTIVE",
                requireSignature: true,
                signedAt: startDate,
                depositAmount: ac.deposit !== null ? (ac.deposit as any) : null,
                termsParameters: {
                    isB2B: ac.isB2B,
                    ...(ac.monthlyPrice !== null ? { monthlyPrice: ac.monthlyPrice } : {}),
                    depositRefundDays: 15,
                    paymentDueDays: 5,
                    curePeriodDays: 10,
                },
                revision: 1,
                createdAt: startDate,
                updatedAt: startDate,
            },
        });

        if (ac.servicePriceIdx !== null) {
            await prisma.contractService.create({
                data: {
                    id: contractService(ac.num * 10),
                    contractId: cId,
                    servicePriceId: priceId(ac.servicePriceIdx),
                    quantity: "1.00" as any,
                    createdAt: startDate,
                },
            });
        }

        await prisma.contractRevision.create({
            data: {
                id: contractRevisionId(ac.num),
                contractId: cId,
                revisionNumber: 1,
                renderedPdfHash: sha256(`HASH-${cId}`),
                signedPdfUrl: `https://storage.servicehub.vn/contracts/${ac.code}-signed.pdf`,
                termsSnapshot: {
                    depositAmount: ac.deposit,
                    termsParameters: {
                        isB2B: ac.isB2B,
                        ...(ac.monthlyPrice !== null ? { monthlyPrice: ac.monthlyPrice } : {}),
                    },
                    sections: ac.sections,
                },
                triggersSnapshot: { triggers: ["TRIG_PAYMENT_CRITICAL", "TRIG_CONTRACT_ACTIVATE"] },
                signedAt: startDate,
                createdAt: startDate,
            },
        });
    }

    // Seed DocumentVector cho HD-AI-LONG-0201 + PLATFORM_POLICY + FEW_SHOT_DISPUTE (khử PII vĩnh viễn)
    const vectorInserts: any[] = [];
    let vecSeq = 1;
    for (const sec of longContractSections) {
        vectorInserts.push({
            id: documentVectorId(vecSeq++),
            docType: "CONTRACT",
            refId: contract(201),
            providerId: providerId(1),
            customerId: userId(101),
            revision: 1,
            chunkKey: sec.heading.slice(0, 100),
            normalizedKey: normalizeViSeed(sec.heading).slice(0, 100),
            contentChunk: sec.body,
            normalizedChunk: normalizeViSeed(sec.body),
        });
    }
    const platformPolicyText =
        "Chính sách hòa giải tranh chấp ServiceHub: Mọi phán quyết phạt tiền, hạn chế tài khoản hoặc chấm dứt hợp đồng phải do Quản trị viên (Admin) phê duyệt; hợp đồng B2B tuân thủ trần phạt tối đa 8% theo Điều 301 Luật Thương mại 2005.";
    vectorInserts.push({
        id: documentVectorId(vecSeq++),
        docType: "PLATFORM_POLICY",
        refId: contractTemplateId(1),
        providerId: null,
        customerId: null,
        revision: 1,
        chunkKey: "CHÍNH SÁCH HÒA GIẢI TRANH CHẤP",
        normalizedKey: normalizeViSeed("CHÍNH SÁCH HÒA GIẢI TRANH CHẤP"),
        contentChunk: platformPolicyText,
        normalizedChunk: normalizeViSeed(platformPolicyText),
    });

    const fewShot1 =
        "Quy tắc: Chậm thanh toán quá hạn. Mô tả: [BÊN B] chậm thanh toán tiền kỳ dịch vụ quá 15 ngày trên hợp đồng B2B của [BÊN A]. Quyết định: FINE (500000 VNĐ, trong trần 8%). Lý do: Đã quá hạn khắc phục Cure Period 10 ngày, áp dụng phạt trong ngưỡng Điều 301 Luật Thương mại 2005.";
    const fewShot2 =
        "Quy tắc: Vi phạm SLA phản hồi sự cố. Mô tả: [BÊN A] chậm cử kỹ thuật viên xử lý rò rỉ nước quá 02 giờ theo cam kết SLA với [BÊN B]. Quyết định: REQUEST_CORRECTION. Lý do: Yêu cầu [BÊN A] hoàn tất sửa chữa trong 24 giờ và xem xét giảm trừ kỳ cước.";
    vectorInserts.push(
        {
            id: documentVectorId(vecSeq++),
            docType: "FEW_SHOT_DISPUTE",
            refId: violationRuleId(1),
            providerId: null,
            customerId: null,
            revision: 1,
            chunkKey: "PRECEDENT_SEED_LATE_PAY",
            normalizedKey: "precedent_seed_late_pay",
            contentChunk: fewShot1,
            normalizedChunk: normalizeViSeed(fewShot1),
        },
        {
            id: documentVectorId(vecSeq++),
            docType: "FEW_SHOT_DISPUTE",
            refId: violationRuleId(6),
            providerId: null,
            customerId: null,
            revision: 1,
            chunkKey: "PRECEDENT_SEED_SLA_2H",
            normalizedKey: "precedent_seed_sla_2h",
            contentChunk: fewShot2,
            normalizedChunk: normalizeViSeed(fewShot2),
        },
    );
    await prisma.documentVector.createMany({ data: vectorInserts, skipDuplicates: true });

    // TriggerExecution cho Case 33 (chưa có Conversation, test fallback TriggerSnapshot)
    await prisma.triggerExecution.create({
        data: {
            id: triggerExecutionId(906),
            triggerVersionId: triggerVersionId(17),
            contractId: contract(5),
            executionKey: `TRIG_PAYMENT_CRITICAL_${contract(5)}_CASE33`,
            idempotencyKey: `IDEMP_PAY_CRIT_${contract(5)}_CASE33`,
            status: "AWAITING_APPROVAL",
            inputSnapshot: {
                daysOverdue: 18,
                debtAmount: 16000000,
                clauseRef: "Điều 3 & Điều 10",
                note: "Hóa đơn quá hạn thanh toán 18 ngày chưa đối soát.",
            },
            resultPayload: { matched: true, requiresApproval: true },
            attemptCount: 1,
            executedAt: new Date(now.getTime() - 4 * hoursMs),
            createdAt: new Date(now.getTime() - 4 * hoursMs),
            updatedAt: new Date(now.getTime() - 4 * hoursMs),
        },
    });

    // 7 ViolationCase chuyên biệt cho AI Dispute Pre-Adjudication (ID 31 -> 37)
    // Case 31: B2B, REPORTED, APPROVED appeal, IDLE, >5 ảnh + 2 video + PII VN + Billing overdue + Tool calling (Điều 10, Phụ lục A)
    await prisma.violationCase.createMany({
        data: [
            {
                id: violationCaseId(31),
                violationRuleId: violationRuleId(4),
                contractId: contract(202),
                providerId: providerId(1),
                reportedBy: userId(101),
                serviceId: serviceId(1),
                status: "REPORTED",
                description:
                    "Khách hàng Nguyễn Văn An (nguyen van an, SĐT 0903123456, CCCD 079095012345) phản ánh sự cố rò rỉ nước phòng 402 lúc 08:00 sáng nhưng đến 13:30 kỹ thuật viên của Quản lý Vinhomes Central Park (0918000001, STK 190012345678) mới có mặt, vi phạm SLA 02 giờ tại Điều 5 Khoản 2. Ngoài ra yêu cầu đối chiếu công nợ hóa đơn và mức trần phạt tại Điều 10, Phụ lục A.",
                isAutoGenerated: false,
                occurredAt: new Date(now.getTime() - 3 * daysMs),
                createdAt: new Date(now.getTime() - 3 * daysMs),
                updatedAt: now,
            },
            // Case 32: B2C, REPORTED, PENDING appeal (hiện trên ViolationAppeals.tsx), IDLE
            {
                id: violationCaseId(32),
                violationRuleId: violationRuleId(2),
                contractId: contract(203),
                providerId: providerId(1),
                reportedBy: userId(201),
                serviceId: serviceId(1),
                status: "REPORTED",
                description:
                    "Ban quản lý lập biên bản khách hàng Trần Thị Mai tự ý thay đổi màu sơn tường phòng và gây ồn ào sau 22h30 theo Điều 5 và Điều 7 trên hợp đồng B2C HD-AI-B2C-0203.",
                isAutoGenerated: false,
                occurredAt: new Date(now.getTime() - 2 * daysMs),
                createdAt: new Date(now.getTime() - 2 * daysMs),
                updatedAt: now,
            },
            // Case 33: REPORTED, isAutoGenerated=true, PENDING appeal, KHÔNG có Conversation (test fallback TriggerSnapshot)
            {
                id: violationCaseId(33),
                violationRuleId: violationRuleId(1),
                contractId: contract(5),
                providerId: providerId(1),
                reportedBy: userId(1),
                serviceId: serviceId(1),
                status: "REPORTED",
                description:
                    "Hệ thống tự động ghi nhận hợp đồng HD-2026-0005 quá hạn thanh toán 18 ngày. Chưa mở phòng hội thoại tranh chấp.",
                isAutoGenerated: true,
                triggerExecutionId: triggerExecutionId(906),
                occurredAt: new Date(now.getTime() - 1 * daysMs),
                createdAt: new Date(now.getTime() - 1 * daysMs),
                updatedAt: now,
            },
            // Case 34: REPORTED, APPROVED appeal, HD-AI-NOVAL-0204 thiếu monthlyPrice -> maxPenaltyCap = null
            {
                id: violationCaseId(34),
                violationRuleId: violationRuleId(4),
                contractId: contract(204),
                providerId: providerId(1),
                reportedBy: userId(103),
                serviceId: serviceId(1),
                status: "REPORTED",
                description:
                    "Tranh chấp chất lượng bàn giao thiết bị trên hợp đồng khung HD-AI-NOVAL-0204 (chưa có đơn giá kỳ dịch vụ để tính trần phạt tự động).",
                isAutoGenerated: false,
                occurredAt: new Date(now.getTime() - 2 * daysMs),
                createdAt: new Date(now.getTime() - 2 * daysMs),
                updatedAt: now,
            },
            // Case 35: REPORTED, APPROVED appeal, PRE-SEEDED READY_FOR_REVIEW (có isPublic=true/false) để test ngay UI 3 roles
            {
                id: violationCaseId(35),
                violationRuleId: violationRuleId(6),
                contractId: contract(201),
                providerId: providerId(1),
                reportedBy: userId(101),
                serviceId: serviceId(1),
                status: "REPORTED",
                description:
                    "Tranh chấp SLA phản hồi sự cố 2 giờ và chi phí sơn tường trên hợp đồng HD-AI-LONG-0201.",
                isAutoGenerated: false,
                occurredAt: new Date(now.getTime() - 2 * daysMs),
                createdAt: new Date(now.getTime() - 2 * daysMs),
                updatedAt: now,
                aiAnalysisStatus: "READY_FOR_REVIEW",
                aiDossierUpdatedAt: now,
                aiDossier: {
                    caseId: violationCaseId(35),
                    aiAnalysisStatus: "READY_FOR_REVIEW",
                    dossierStatus: "READY_FOR_REVIEW",
                    disclaimer: "AI chỉ hỗ trợ tổng hợp, không có giá trị pháp lý.",
                    imageAttachmentCount: 2,
                    videoAttachmentCount: 1,
                    chronologicalTimeline: [
                        {
                            timestamp: new Date(now.getTime() - 48 * hoursMs).toISOString(),
                            actor: "CUSTOMER",
                            event: "Khách hàng Nguyễn Văn An báo cáo sự cố khẩn cấp cần kỹ thuật viên kiểm tra trong vòng 02 giờ.",
                            evidenceRef: "ev-seed-35-1",
                            isPublic: true,
                        },
                        {
                            timestamp: new Date(now.getTime() - 42 * hoursMs).toISOString(),
                            actor: "PROVIDER",
                            event: "Nhà cung cấp xác nhận điều phối kỹ thuật viên chậm do trùng lịch bảo trì.",
                            evidenceRef: "msg-seed-35-2",
                            isPublic: true,
                        },
                        {
                            timestamp: new Date(now.getTime() - 36 * hoursMs).toISOString(),
                            actor: "ADMIN",
                            event: "[Nội bộ Admin] Đối soát công nợ hợp đồng HD-AI-LONG-0201 và kiểm tra trần 8% B2B.",
                            evidenceRef: null,
                            isPublic: false,
                        },
                    ],
                    contractClauseAnalysis: [
                        {
                            clauseNumber: "Điều 5. Cam kết thời gian phản hồi sự cố khẩn cấp (SLA 2 giờ)",
                            clauseTitle: "Cam kết thời gian phản hồi sự cố khẩn cấp (SLA 2 giờ)",
                            agreementText:
                                "Bên A có nghĩa vụ cử nhân viên kỹ thuật xử lý sự cố điện nước khẩn cấp trong vòng 02 giờ kể từ khi nhận thông báo trên hệ thống.",
                            finding: "VIOLATED",
                            findingExplanation: "Thời gian phản hồi thực tế chậm hơn ngưỡng cam kết 02 giờ.",
                        },
                        {
                            clauseNumber: "Điều 10. Đơn phương chấm dứt và Trần phạt vi phạm 8% B2B",
                            clauseTitle: "Trần phạt vi phạm 8% B2B",
                            agreementText:
                                "Tổng mức phạt vi phạm B2B không vượt quá 8% giá trị phần nghĩa vụ hợp đồng bị vi phạm theo Điều 301 Luật Thương mại 2005.",
                            finding: "COMPLIANT",
                            findingExplanation: "Áp dụng mức phạt tối đa không vượt trần 8% (960.000 VNĐ trên 12.000.000 VNĐ).",
                        },
                    ],
                    penaltyAssessment: {
                        contractType: "B2B",
                        claimedAmount: 1500000,
                        maxPenaltyCap: 960000,
                        maxRefundCap: 24000000,
                        capValidationSource: "PenaltyCapValidatorService:rule-vn-commercial-law-8-percent",
                        isPenaltyWithinCap: false,
                        validationNote:
                            "Yêu cầu phạt 1.500.000 VNĐ vượt trần phạt vi phạm 8% (960.000 VNĐ) theo Điều 301 Luật Thương mại 2005.",
                    },
                    settlement: {
                        proposedByAi: {
                            suggestedActionType: "FINE",
                            suggestedPenaltyAmount: 500000,
                            suggestedRefundAmount: 300000,
                            rationale:
                                "Vi phạm cam kết SLA 02 giờ tại Điều 5; đề xuất mức phạt 500.000 VNĐ (nằm trong trần B2B 8% = 960.000 VNĐ) và ghi nhận hoàn trả tham khảo 300.000 VNĐ theo Phụ lục A.",
                        },
                        humanOverride: {
                            finalActionType: null,
                            finalPenaltyAmount: null,
                            overrideReason: null,
                            reviewedBy: null,
                            reviewedAt: null,
                        },
                    },
                },
            },
            // Case 36: REPORTED, PENDING appeal, PRE-SEEDED DEGRADED_MANUAL_REVIEW (test Tier 3 UI banner)
            {
                id: violationCaseId(36),
                violationRuleId: violationRuleId(2),
                contractId: contract(7),
                providerId: providerId(1),
                reportedBy: userId(201),
                serviceId: serviceId(1),
                status: "REPORTED",
                description: "Phản ánh vi phạm trật tự sau 22h30 tại hợp đồng HD-2026-0007 (mẫu DEGRADED_MANUAL_REVIEW).",
                isAutoGenerated: false,
                occurredAt: new Date(now.getTime() - 3 * daysMs),
                createdAt: new Date(now.getTime() - 3 * daysMs),
                updatedAt: now,
                aiAnalysisStatus: "DEGRADED_MANUAL_REVIEW",
                aiDossierUpdatedAt: now,
                aiDossier: {
                    caseId: violationCaseId(36),
                    aiAnalysisStatus: "DEGRADED_MANUAL_REVIEW",
                    dossierStatus: "DEGRADED_MANUAL_REVIEW",
                    disclaimer: "AI chỉ hỗ trợ tổng hợp, không có giá trị pháp lý.",
                    imageAttachmentCount: 1,
                    videoAttachmentCount: 0,
                    chronologicalTimeline: [
                        {
                            timestamp: new Date(now.getTime() - 3 * daysMs).toISOString(),
                            actor: "PROVIDER",
                            event: "Báo cáo vi phạm nội quy tiếng ồn sau 22h30.",
                            evidenceRef: null,
                            isPublic: true,
                        },
                    ],
                    contractClauseAnalysis: [
                        {
                            clauseNumber: "Điều 7",
                            clauseTitle: "Quyền và nghĩa vụ Bên Thuê & Trật tự an toàn PCCC",
                            agreementText: "không gây tiếng ồn lớn sau 22h00 đêm ảnh hưởng trật tự công cộng khu dân cư",
                            finding: "UNCLEAR",
                            findingExplanation: "Điều khoản đối chiếu tự động từ chỉ mục hợp đồng (cần Quản trị viên rà soát thủ công).",
                        },
                    ],
                    penaltyAssessment: {
                        contractType: "B2C",
                        claimedAmount: null,
                        maxPenaltyCap: 3200000,
                        maxRefundCap: 16000000,
                        capValidationSource: "PenaltyCapValidatorService:rule-vn-consumer-law-2023",
                        isPenaltyWithinCap: true,
                        validationNote: "Ngưỡng tham chiếu xử phạt B2C tối đa: 3.200.000 VNĐ (Luật Bảo vệ quyền lợi NTD 2023).",
                    },
                    settlement: {
                        proposedByAi: {
                            suggestedActionType: "REQUEST_CORRECTION",
                            suggestedPenaltyAmount: null,
                            suggestedRefundAmount: null,
                            rationale: "Chế độ dự phòng tất định (LLM_UNAVAILABLE): Vui lòng Quản trị viên rà soát thủ công.",
                        },
                        humanOverride: {
                            finalActionType: null,
                            finalPenaltyAmount: null,
                            overrideReason: null,
                            reviewedBy: null,
                            reviewedAt: null,
                        },
                    },
                },
            },
            // Case 37: RESOLVED, APPROVED appeal đã chốt + PRE-SEEDED HUMAN_ACCEPTED (Closed-loop resolved)
            {
                id: violationCaseId(37),
                violationRuleId: violationRuleId(1),
                contractId: contract(6),
                providerId: providerId(1),
                reportedBy: userId(1),
                serviceId: serviceId(1),
                status: "RESOLVED",
                description: "Tranh chấp phí trễ hạn thanh toán trên hợp đồng HD-2026-0006 (đã chốt HUMAN_ACCEPTED).",
                isAutoGenerated: false,
                occurredAt: new Date(now.getTime() - 6 * daysMs),
                createdAt: new Date(now.getTime() - 6 * daysMs),
                updatedAt: now,
                aiAnalysisStatus: "HUMAN_ACCEPTED",
                aiDossierUpdatedAt: now,
                aiDossier: {
                    caseId: violationCaseId(37),
                    aiAnalysisStatus: "HUMAN_ACCEPTED",
                    dossierStatus: "HUMAN_ACCEPTED",
                    disclaimer: "AI chỉ hỗ trợ tổng hợp, không có giá trị pháp lý.",
                    imageAttachmentCount: 1,
                    videoAttachmentCount: 0,
                    chronologicalTimeline: [
                        {
                            timestamp: new Date(now.getTime() - 6 * daysMs).toISOString(),
                            actor: "SYSTEM",
                            event: "Ghi nhận hóa đơn chậm thanh toán trên HD-2026-0006.",
                            evidenceRef: null,
                            isPublic: true,
                        },
                    ],
                    contractClauseAnalysis: [
                        {
                            clauseNumber: "Điều 3",
                            clauseTitle: "Giá thuê và phương thức thanh toán",
                            agreementText: "Tiền thuê được thanh toán định kỳ hàng tháng từ ngày 01 đến ngày 05 của kỳ thanh toán",
                            finding: "VIOLATED",
                            findingExplanation: "Thanh toán chậm sau ngày 05 của kỳ thanh toán.",
                        },
                    ],
                    penaltyAssessment: {
                        contractType: "B2C",
                        claimedAmount: 400000,
                        maxPenaltyCap: 3200000,
                        maxRefundCap: 16000000,
                        capValidationSource: "PenaltyCapValidatorService:rule-vn-consumer-law-2023",
                        isPenaltyWithinCap: true,
                        validationNote: "Yêu cầu phạt 400.000 VNĐ nằm trong ngưỡng cho phép.",
                    },
                    settlement: {
                        proposedByAi: {
                            suggestedActionType: "FINE",
                            suggestedPenaltyAmount: 400000,
                            suggestedRefundAmount: null,
                            rationale: "Áp dụng phạt vi phạm 400.000 VNĐ theo đúng đề xuất.",
                        },
                        humanOverride: {
                            finalActionType: "FINE",
                            finalPenaltyAmount: 400000,
                            overrideReason: "Admin đồng ý mức phạt 400.000 VNĐ theo biên bản hòa giải.",
                            reviewedBy: userId(1),
                            reviewedAt: new Date(now.getTime() - 1 * daysMs).toISOString(),
                        },
                    },
                },
            },
        ],
        skipDuplicates: true,
    });

    // Appeals cho Cases 31..37 (để test cả Conversation DISPUTE lẫn Drawer trên ViolationAppeals.tsx)
    await prisma.violationAppeal.createMany({
        data: [
            {
                id: appealId(901),
                violationCaseId: violationCaseId(31),
                appellantId: userId(201),
                reviewedBy: userId(1),
                reason: "Nhà cung cấp đề nghị đối chất về thời điểm tiếp nhận sự cố nước và công nợ hóa đơn quá hạn theo Điều 10 & Phụ lục A.",
                status: "APPROVED",
                reviewedAt: new Date(now.getTime() - 2 * daysMs),
                resolutionNote: null,
                createdAt: new Date(now.getTime() - 2 * daysMs),
                updatedAt: now,
            },
            {
                id: appealId(902),
                violationCaseId: violationCaseId(32),
                appellantId: userId(102),
                reason: "Khách thuê Trần Thị Mai không đồng ý biên bản sơn phòng vì vết sơn có từ trước khi bàn giao.",
                status: "PENDING",
                createdAt: new Date(now.getTime() - 1 * daysMs),
                updatedAt: now,
            },
            {
                id: appealId(903),
                violationCaseId: violationCaseId(33),
                appellantId: userId(105),
                reason: "Khách hàng Võ Thị Bích Thảo đã chuyển khoản nhưng hệ thống chưa đối soát hóa đơn.",
                status: "PENDING",
                createdAt: new Date(now.getTime() - 12 * hoursMs),
                updatedAt: now,
            },
            {
                id: appealId(904),
                violationCaseId: violationCaseId(34),
                appellantId: userId(201),
                reviewedBy: userId(1),
                reason: "Hai bên đề nghị Admin phân xử tranh chấp bàn giao trên hợp đồng khung chưa có đơn giá.",
                status: "APPROVED",
                reviewedAt: new Date(now.getTime() - 1 * daysMs),
                resolutionNote: null,
                createdAt: new Date(now.getTime() - 1 * daysMs),
                updatedAt: now,
            },
            {
                id: appealId(905),
                violationCaseId: violationCaseId(35),
                appellantId: userId(201),
                reviewedBy: userId(1),
                reason: "Nhà cung cấp và khách hàng đồng ý mở phòng đối chất tranh chấp SLA 2 giờ trên HD-AI-LONG-0201.",
                status: "APPROVED",
                reviewedAt: new Date(now.getTime() - 2 * daysMs),
                resolutionNote: null,
                createdAt: new Date(now.getTime() - 2 * daysMs),
                updatedAt: now,
            },
            {
                id: appealId(906),
                violationCaseId: violationCaseId(36),
                appellantId: userId(107),
                reason: "Khách hàng Đỗ Thanh Hằng đề nghị xem xét lại biên bản tiếng ồn do sự cố ngoài ý muốn.",
                status: "PENDING",
                createdAt: new Date(now.getTime() - 2 * daysMs),
                updatedAt: now,
            },
            {
                id: appealId(907),
                violationCaseId: violationCaseId(37),
                appellantId: userId(106),
                reviewedBy: userId(1),
                reason: "Khách hàng Hoàng Quốc Bảo đề nghị giảm nhẹ mức phạt chậm thanh toán.",
                status: "APPROVED",
                reviewedAt: new Date(now.getTime() - 3 * daysMs),
                resolutionNote: "FINE: Admin đồng ý mức phạt 400.000 VNĐ theo biên bản hòa giải.",
                createdAt: new Date(now.getTime() - 4 * daysMs),
                updatedAt: new Date(now.getTime() - 1 * daysMs),
            },
        ],
        skipDuplicates: true,
    });

    // Evidence cho Case 31 (>5 ảnh Cloudinary + 2 video + 1 non-Cloudinary URL để test SSRF Guard & giới hạn 5 ảnh)
    await prisma.violationEvidence.createMany({
        data: [
            { id: evidenceId(901), violationCaseId: violationCaseId(31), fileUrl: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000001/dispute-31-1.jpg` },
            { id: evidenceId(902), violationCaseId: violationCaseId(31), fileUrl: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000002/dispute-31-2.jpg` },
            { id: evidenceId(903), violationCaseId: violationCaseId(31), fileUrl: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000003/dispute-31-3.jpg` },
            { id: evidenceId(904), violationCaseId: violationCaseId(31), fileUrl: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000004/dispute-31-4.jpg` },
            { id: evidenceId(905), violationCaseId: violationCaseId(31), fileUrl: `https://res.cloudinary.com/${cloudName}/video/upload/v1700000005/dispute-31-video.mp4` },
            { id: evidenceId(906), violationCaseId: violationCaseId(31), fileUrl: "https://images.unsplash.com/photo-1584622650111-993a426fbf0a?w=800" },
            { id: evidenceId(907), violationCaseId: violationCaseId(35), fileUrl: `https://res.cloudinary.com/${cloudName}/image/upload/v1700000006/dispute-35-1.jpg` },
            { id: evidenceId(908), violationCaseId: violationCaseId(35), fileUrl: `https://res.cloudinary.com/${cloudName}/video/upload/v1700000007/dispute-35-video.mp4` },
            { id: evidenceId(909), violationCaseId: violationCaseId(32), fileUrl: "https://images.unsplash.com/photo-1581578731548-c64695cc6952?w=800" },
        ],
        skipDuplicates: true,
    });

    await prisma.violationAction.create({
        data: {
            id: actionId(902),
            violationCaseId: violationCaseId(37),
            performedBy: userId(1),
            actionType: "FINE",
            reason: "Admin đồng ý mức phạt 400.000 VNĐ theo biên bản hòa giải.",
            amount: "400000.00" as any,
            createdAt: new Date(now.getTime() - 1 * daysMs),
        },
    });

    // =========================================================================
    // 7. BỔ SUNG DỮ LIỆU GIA HẠN HỢP ĐỒNG CHO TÀI KHOẢN support@vinhomes.vn
    //    (userId(201) sở hữu 2 hồ sơ: Provider 1 - BĐS & Provider 26 - Dịch vụ ngoài)
    // =========================================================================
    console.log("    -> Đang bổ sung kịch bản Gia hạn hợp đồng cho tài khoản support@vinhomes.vn...");

    const addMonthsUtc = (base: Date, months: number): Date => {
        const y = base.getUTCFullYear();
        const m = base.getUTCMonth();
        const d = base.getUTCDate();
        const target = new Date(Date.UTC(y, m + months, 1));
        const maxDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
        target.setUTCDate(Math.min(d, maxDay));
        return target;
    };

    const utcDateOffset = (daysOffset: number): Date => {
        const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        base.setUTCDate(base.getUTCDate() + daysOffset);
        return base;
    };

    const revisionByContractMap = new Map<string, string>();
    for (const r of revisionInserts) {
        revisionByContractMap.set(r.contractId, r.id);
    }
    for (const r of scRevisionInserts) {
        revisionByContractMap.set(r.contractId, r.id);
    }

    const renewalContractMetaMap = new Map<string, {
        customerId: string;
        providerId: string;
        endDate: Date | null;
        revision: number;
        revisionId: string | null;
    }>();

    for (const c of contractInserts) {
        renewalContractMetaMap.set(c.id, {
            customerId: c.customerId,
            providerId: c.providerId,
            endDate: c.endDate ?? null,
            revision: 1,
            revisionId: revisionByContractMap.get(c.id) ?? null,
        });
    }
    for (const sc of scContractInserts) {
        renewalContractMetaMap.set(sc.id, {
            customerId: sc.customerId,
            providerId: sc.providerId,
            endDate: sc.endDate ?? null,
            revision: sc.revision ?? 1,
            revisionId: revisionByContractMap.get(sc.id) ?? null,
        });
    }

    type SeedRenewalContractSpec = {
        num: number;
        code: string;
        providerNum: number;
        custNum: number;
        roomNum: number | null;
        status: "DRAFT" | "PENDING_SIGNATURE" | "ACTIVE" | "WAIT" | "EXPIRED";
        startDate: Date;
        endDate: Date;
        signedAt: Date | null;
        deposit: number;
        servicePriceIndices: number[];
        renewedFromNum?: number;
        settlementStatus?: "NONE" | "PENDING_SETTLEMENT" | "SETTLED";
        requireSignature?: boolean;
        fileNum?: number;
        revision?: number;
        withRevisionRecord?: boolean;
        termsParamsExtra?: Record<string, unknown>;
    };

    const p1ActiveStart = utcDateOffset(-350);
    const p1ParentDraftEnd = utcDateOffset(20);
    const p1ParentSignEnd = utcDateOffset(25);
    const p1ParentWaitEnd = utcDateOffset(12);
    const p1ProactiveParentEnd = utcDateOffset(18);
    const p26ParentDraftEnd = utcDateOffset(22);
    const p26ParentWaitEnd = utcDateOffset(14);

    // Tạo hợp đồng gốc trước, hợp đồng gia hạn nối tiếp sau để đảm bảo FK renewedFromContractId
    const renewalParentSpecs: SeedRenewalContractSpec[] = [
        // Provider 1 (PROPERTY_MANAGER - support@vinhomes.vn)
        {
            num: 210,
            code: "HD-REN-CLEAN-210",
            providerNum: 1,
            custNum: 108,
            roomNum: 13,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: utcDateOffset(14),
            signedAt: utcDateOffset(-349),
            deposit: 5000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 211,
            code: "HD-REN-SRC-DRAFT-211",
            providerNum: 1,
            custNum: 109,
            roomNum: 14,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: p1ParentDraftEnd,
            signedAt: utcDateOffset(-349),
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 213,
            code: "HD-REN-SRC-SIGN-213",
            providerNum: 1,
            custNum: 112,
            roomNum: 15,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: p1ParentSignEnd,
            signedAt: utcDateOffset(-349),
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 215,
            code: "HD-REN-SRC-WAIT-215",
            providerNum: 1,
            custNum: 113,
            roomNum: 16,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: p1ParentWaitEnd,
            signedAt: utcDateOffset(-349),
            deposit: 7000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 217,
            code: "HD-REN-REJECTED-217",
            providerNum: 1,
            custNum: 114,
            roomNum: 17,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: utcDateOffset(30),
            signedAt: utcDateOffset(-349),
            deposit: 5000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 218,
            code: "HD-REN-CANCELLED-218",
            providerNum: 1,
            custNum: 115,
            roomNum: 18,
            status: "EXPIRED",
            startDate: utcDateOffset(-380),
            endDate: utcDateOffset(-15),
            signedAt: utcDateOffset(-379),
            deposit: 5000000,
            servicePriceIndices: [1, 2, 3],
            settlementStatus: "SETTLED",
            withRevisionRecord: true,
        },
        {
            num: 219,
            code: "HD-REN-EXPIRED-REQ-219",
            providerNum: 1,
            custNum: 116,
            roomNum: 19,
            status: "EXPIRED",
            startDate: utcDateOffset(-375),
            endDate: utcDateOffset(-10),
            signedAt: utcDateOffset(-374),
            deposit: 5000000,
            servicePriceIndices: [1, 2, 3],
            settlementStatus: "PENDING_SETTLEMENT",
            withRevisionRecord: true,
        },
        {
            num: 220,
            code: "HD-REN-PROACTIVE-SRC-220",
            providerNum: 1,
            custNum: 117,
            roomNum: 20,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: p1ProactiveParentEnd,
            signedAt: utcDateOffset(-349),
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 222,
            code: "HD-REN-READY-PROACTIVE-222",
            providerNum: 1,
            custNum: 118,
            roomNum: 21,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: utcDateOffset(10),
            signedAt: utcDateOffset(-349),
            deposit: 5500000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        // Provider 26 (EXTERNAL_SERVICE - support@vinhomes.vn)
        {
            num: 223,
            code: "HD-DV-REN-SRC-DRAFT-223",
            providerNum: 26,
            custNum: 109,
            roomNum: null,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: p26ParentDraftEnd,
            signedAt: utcDateOffset(-349),
            deposit: 0,
            servicePriceIndices: [56],
            withRevisionRecord: true,
        },
        {
            num: 225,
            code: "HD-DV-REN-SRC-WAIT-225",
            providerNum: 26,
            custNum: 110,
            roomNum: null,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: p26ParentWaitEnd,
            signedAt: utcDateOffset(-349),
            deposit: 500000,
            servicePriceIndices: [55],
            withRevisionRecord: true,
        },
        {
            num: 227,
            code: "HD-DV-REN-REJECTED-227",
            providerNum: 26,
            custNum: 111,
            roomNum: null,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: utcDateOffset(28),
            signedAt: utcDateOffset(-349),
            deposit: 0,
            servicePriceIndices: [57],
            withRevisionRecord: true,
        },
        {
            num: 228,
            code: "HD-DV-REN-EXPIRED-228",
            providerNum: 26,
            custNum: 112,
            roomNum: null,
            status: "EXPIRED",
            startDate: utcDateOffset(-380),
            endDate: utcDateOffset(-12),
            signedAt: utcDateOffset(-379),
            deposit: 0,
            servicePriceIndices: [56],
            settlementStatus: "PENDING_SETTLEMENT",
            withRevisionRecord: true,
        },
        {
            num: 229,
            code: "HD-DV-REN-CANCELLED-229",
            providerNum: 26,
            custNum: 113,
            roomNum: null,
            status: "EXPIRED",
            startDate: utcDateOffset(-390),
            endDate: utcDateOffset(-20),
            signedAt: utcDateOffset(-389),
            deposit: 0,
            servicePriceIndices: [55],
            settlementStatus: "SETTLED",
            withRevisionRecord: true,
        },
        // Edge case 1 (Provider 1): Trùng phòng 22 (khách khác có HĐ WAIT gối lịch sau khi HĐ 230 kết thúc)
        {
            num: 230,
            code: "HD-REN-CONFLICT-SRC-230",
            providerNum: 1,
            custNum: 119,
            roomNum: 22,
            status: "ACTIVE",
            startDate: p1ActiveStart,
            endDate: utcDateOffset(15),
            signedAt: utcDateOffset(-349),
            deposit: 5500000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        {
            num: 231,
            code: "HD-REN-CONFLICT-OCCUPIER-231",
            providerNum: 1,
            custNum: 120,
            roomNum: 22,
            status: "WAIT",
            startDate: utcDateOffset(20),
            endDate: utcDateOffset(385),
            signedAt: utcDateOffset(-2),
            deposit: 5500000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        // Edge case 2 (Provider 1): Lệch revision (contract ở revision 2 nhưng request giữ expectedContractRevision = 1)
        {
            num: 232,
            code: "HD-REN-STALE-REV-232",
            providerNum: 1,
            custNum: 121,
            roomNum: 23,
            status: "ACTIVE",
            startDate: utcDateOffset(-345),
            endDate: utcDateOffset(20),
            signedAt: utcDateOffset(-344),
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            revision: 2,
            withRevisionRecord: true,
        },
        // Edge case 3 (Provider 1): HĐ ACTIVE đã quá endDate (bắt đầu gia hạn phải tự nâng về hôm nay)
        {
            num: 233,
            code: "HD-REN-PASTEND-233",
            providerNum: 1,
            custNum: 122,
            roomNum: 24,
            status: "ACTIVE",
            startDate: utcDateOffset(-370),
            endDate: utcDateOffset(-5),
            signedAt: utcDateOffset(-369),
            deposit: 5000000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
        // Edge case 4 (Provider 1): HĐ gốc & bản nháp gia hạn không cần ký số (requireSignature = false)
        {
            num: 234,
            code: "HD-REN-NOSIG-SRC-234",
            providerNum: 1,
            custNum: 123,
            roomNum: 25,
            status: "ACTIVE",
            requireSignature: false,
            startDate: utcDateOffset(-347),
            endDate: utcDateOffset(18),
            signedAt: null,
            deposit: 4500000,
            servicePriceIndices: [1, 2, 3],
            withRevisionRecord: true,
        },
    ];

    const renewalChildSpecs: SeedRenewalContractSpec[] = [
        // Provider 1 children
        {
            num: 212,
            code: "HD-REN-NEW-DRAFT-212",
            providerNum: 1,
            custNum: 109,
            roomNum: 14,
            status: "DRAFT",
            startDate: p1ParentDraftEnd,
            endDate: addMonthsUtc(p1ParentDraftEnd, 12),
            signedAt: null,
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            renewedFromNum: 211,
            revision: 1,
            termsParamsExtra: { renewalSource: "CUSTOMER_REQUEST", renewalRequestId: renewalRequestId(6) },
        },
        {
            num: 214,
            code: "HD-REN-NEW-SIGN-214",
            providerNum: 1,
            custNum: 112,
            roomNum: 15,
            status: "PENDING_SIGNATURE",
            startDate: p1ParentSignEnd,
            endDate: addMonthsUtc(p1ParentSignEnd, 6),
            signedAt: null,
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            renewedFromNum: 213,
            fileNum: 214,
            revision: 2,
            withRevisionRecord: true,
            termsParamsExtra: { renewalSource: "CUSTOMER_REQUEST", renewalRequestId: renewalRequestId(7) },
        },
        {
            num: 216,
            code: "HD-REN-NEW-WAIT-216",
            providerNum: 1,
            custNum: 113,
            roomNum: 16,
            status: "WAIT",
            startDate: p1ParentWaitEnd,
            endDate: addMonthsUtc(p1ParentWaitEnd, 12),
            signedAt: utcDateOffset(-2),
            deposit: 7000000,
            servicePriceIndices: [1, 2, 3],
            renewedFromNum: 215,
            fileNum: 216,
            revision: 2,
            withRevisionRecord: true,
            termsParamsExtra: { renewalSource: "CUSTOMER_REQUEST", renewalRequestId: renewalRequestId(8) },
        },
        {
            num: 221,
            code: "HD-REN-PROACTIVE-NEW-221",
            providerNum: 1,
            custNum: 117,
            roomNum: 20,
            status: "DRAFT",
            startDate: p1ProactiveParentEnd,
            endDate: addMonthsUtc(p1ProactiveParentEnd, 12),
            signedAt: null,
            deposit: 6000000,
            servicePriceIndices: [1, 2, 3],
            renewedFromNum: 220,
            revision: 1,
            termsParamsExtra: { renewalSource: "PROVIDER_PROACTIVE" },
        },
        {
            num: 235,
            code: "HD-REN-NOSIG-DRAFT-235",
            providerNum: 1,
            custNum: 123,
            roomNum: 25,
            status: "DRAFT",
            requireSignature: false,
            startDate: utcDateOffset(18),
            endDate: addMonthsUtc(utcDateOffset(18), 6),
            signedAt: null,
            deposit: 4500000,
            servicePriceIndices: [1, 2, 3],
            renewedFromNum: 234,
            revision: 1,
            termsParamsExtra: { renewalSource: "CUSTOMER_REQUEST", renewalRequestId: renewalRequestId(15) },
        },
        // Provider 26 children
        {
            num: 224,
            code: "HD-DV-REN-NEW-DRAFT-224",
            providerNum: 26,
            custNum: 109,
            roomNum: null,
            status: "DRAFT",
            startDate: p26ParentDraftEnd,
            endDate: addMonthsUtc(p26ParentDraftEnd, 12),
            signedAt: null,
            deposit: 0,
            servicePriceIndices: [56],
            renewedFromNum: 223,
            revision: 1,
            termsParamsExtra: { renewalSource: "CUSTOMER_REQUEST", renewalRequestId: renewalRequestId(24) },
        },
        {
            num: 226,
            code: "HD-DV-REN-NEW-WAIT-226",
            providerNum: 26,
            custNum: 110,
            roomNum: null,
            status: "WAIT",
            startDate: p26ParentWaitEnd,
            endDate: addMonthsUtc(p26ParentWaitEnd, 6),
            signedAt: utcDateOffset(-1),
            deposit: 500000,
            servicePriceIndices: [55],
            renewedFromNum: 225,
            fileNum: 226,
            revision: 2,
            withRevisionRecord: true,
            termsParamsExtra: { renewalSource: "CUSTOMER_REQUEST", renewalRequestId: renewalRequestId(25) },
        },
    ];

    const insertRenewalContractBatch = async (specs: SeedRenewalContractSpec[]) => {
        const cRows: any[] = [];
        const csRows: any[] = [];
        const ctRows: any[] = [];
        const fileRows: any[] = [];
        const revRows: any[] = [];

        for (const spec of specs) {
            const cId = contract(spec.num);
            const termsParameters = {
                depositRefundDays: 15,
                meterBillingDay: 25,
                paymentDueDays: 5,
                curePeriodDays: 10,
                silentAcceptanceHours: 48,
                ...(spec.termsParamsExtra || {}),
            };
            const revNum = spec.revision ?? 1;

            cRows.push({
                id: cId,
                contractNumber: spec.code,
                providerId: providerId(spec.providerNum),
                roomId: spec.roomNum ? roomId(spec.roomNum) : null,
                customerId: userId(spec.custNum),
                startDate: spec.startDate,
                endDate: spec.endDate,
                status: spec.status,
                requireSignature: spec.requireSignature ?? true,
                signedAt: spec.signedAt,
                depositAmount: spec.deposit as any,
                settlementStatus: spec.settlementStatus ?? "NONE",
                renewedFromContractId: spec.renewedFromNum ? contract(spec.renewedFromNum) : null,
                termsParameters,
                revision: revNum,
                createdAt: spec.startDate < now ? spec.startDate : utcDateOffset(-3),
                updatedAt: now,
            });

            renewalContractMetaMap.set(cId, {
                customerId: userId(spec.custNum),
                providerId: providerId(spec.providerNum),
                endDate: spec.endDate,
                revision: revNum,
                revisionId: spec.withRevisionRecord ? contractRevisionId(spec.num) : null,
            });

            if (spec.fileNum) {
                fileRows.push({
                    id: fileId(spec.fileNum),
                    contractId: cId,
                    pdfUrl: `https://cdn.servicehub.local/seed-contracts/${spec.code}.pdf`,
                    hashContract: sha256(`HASH-${cId}`),
                });
            }

            spec.servicePriceIndices.forEach((pIdx, idx) => {
                csRows.push({
                    id: contractService(spec.num * 10 + idx + 1),
                    contractId: cId,
                    servicePriceId: priceId(pIdx),
                    quantity: "1.00" as any,
                    createdAt: now,
                });
            });

            for (let t = 1; t <= 12; t++) {
                ctRows.push({
                    id: contractTermId(spec.num * 20 + t),
                    contractId: cId,
                    termId: termId(t),
                    createdAt: now,
                });
            }

            if (spec.withRevisionRecord) {
                revRows.push({
                    id: contractRevisionId(spec.num),
                    contractId: cId,
                    revisionNumber: revNum,
                    renderedPdfHash: sha256(`HASH-${cId}`),
                    signedPdfUrl: spec.signedAt ? `https://storage.servicehub.vn/contracts/${spec.code}-signed.pdf` : null,
                    termsSnapshot: {
                        depositAmount: spec.deposit,
                        termsParameters,
                        terms: activeTerms,
                    },
                    triggersSnapshot: { triggers: ["TRIG_CONTRACT_ACTIVATE", "TRIG_EXPIRY_NOTICE_30D"] },
                    signedAt: spec.signedAt ?? now,
                    createdAt: now,
                });
            }
        }

        await prisma.contract.createMany({ data: cRows, skipDuplicates: true });
        await Promise.all([
            prisma.contractService.createMany({ data: csRows, skipDuplicates: true }),
            prisma.contractTerm.createMany({ data: ctRows, skipDuplicates: true }),
            fileRows.length > 0 ? prisma.contractFile.createMany({ data: fileRows, skipDuplicates: true }) : Promise.resolve(),
            revRows.length > 0 ? prisma.contractRevision.createMany({ data: revRows, skipDuplicates: true }) : Promise.resolve(),
        ]);
    };

    await insertRenewalContractBatch(renewalParentSpecs);
    await insertRenewalContractBatch(renewalChildSpecs);

    type RenewalRequestSeedInput = {
        reqNum: number;
        contractNum: number;
        extendMonths: number;
        status: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED" | "EXPIRED";
        resultingContractNum?: number;
        resultingContractRevision?: number;
        expectedContractRevisionOverride?: number;
        requestedEndDateOverride?: Date;
        reviewedAt?: Date;
        decisionNote?: string;
        createdDaysAgo: number;
    };

    const renewalRequestSeeds: RenewalRequestSeedInput[] = [
        // Provider 1 (PROPERTY_MANAGER - support@vinhomes.vn)
        { reqNum: 1, contractNum: 9, extendMonths: 12, status: "PENDING", createdDaysAgo: 2 },
        { reqNum: 2, contractNum: 210, extendMonths: 6, status: "PENDING", createdDaysAgo: 1 },
        { reqNum: 3, contractNum: 6, extendMonths: 12, status: "PENDING", createdDaysAgo: 1 },
        { reqNum: 4, contractNum: 7, extendMonths: 6, status: "PENDING", createdDaysAgo: 3 },
        { reqNum: 5, contractNum: 181, extendMonths: 12, status: "PENDING", createdDaysAgo: 2 },
        {
            reqNum: 6,
            contractNum: 211,
            extendMonths: 12,
            status: "APPROVED",
            resultingContractNum: 212,
            resultingContractRevision: 1,
            reviewedAt: utcDateOffset(-2),
            decisionNote: "Đã duyệt gia hạn thêm 12 tháng, tạo bản nháp HD-REN-NEW-DRAFT-212 chờ hoàn thiện & ký.",
            createdDaysAgo: 4,
        },
        {
            reqNum: 7,
            contractNum: 213,
            extendMonths: 6,
            status: "APPROVED",
            resultingContractNum: 214,
            resultingContractRevision: 2,
            reviewedAt: utcDateOffset(-3),
            decisionNote: "Provider đã ký số và gửi HĐ gia hạn HD-REN-NEW-SIGN-214 cho khách hàng.",
            createdDaysAgo: 5,
        },
        {
            reqNum: 8,
            contractNum: 215,
            extendMonths: 12,
            status: "APPROVED",
            resultingContractNum: 216,
            resultingContractRevision: 2,
            reviewedAt: utcDateOffset(-4),
            decisionNote: "Hai bên đã xác nhận xong, HĐ HD-REN-NEW-WAIT-216 đang ở trạng thái WAIT chờ ngày hiệu lực.",
            createdDaysAgo: 7,
        },
        {
            reqNum: 9,
            contractNum: 217,
            extendMonths: 12,
            status: "REJECTED",
            reviewedAt: utcDateOffset(-1),
            decisionNote: "Tòa nhà có kế hoạch bảo trì hệ thống kỹ thuật tầng 17 trong quý tới, chưa thể gia hạn.",
            createdDaysAgo: 5,
        },
        {
            reqNum: 10,
            contractNum: 218,
            extendMonths: 6,
            status: "CANCELLED",
            decisionNote: "Khách hàng chủ động rút yêu cầu gia hạn trước khi duyệt.",
            createdDaysAgo: 20,
        },
        {
            reqNum: 11,
            contractNum: 219,
            extendMonths: 12,
            status: "EXPIRED",
            decisionNote: "Yêu cầu gia hạn quá hạn do hợp đồng gốc đã hết hiệu lực.",
            createdDaysAgo: 18,
        },
        { reqNum: 12, contractNum: 230, extendMonths: 12, status: "PENDING", createdDaysAgo: 1 },
        { reqNum: 13, contractNum: 232, extendMonths: 12, status: "PENDING", expectedContractRevisionOverride: 1, createdDaysAgo: 2 },
        {
            reqNum: 14,
            contractNum: 233,
            extendMonths: 12,
            status: "PENDING",
            requestedEndDateOverride: addMonthsUtc(utcDateOffset(0), 12),
            createdDaysAgo: 1,
        },
        {
            reqNum: 15,
            contractNum: 234,
            extendMonths: 6,
            status: "APPROVED",
            resultingContractNum: 235,
            resultingContractRevision: 1,
            reviewedAt: utcDateOffset(-1),
            decisionNote: "Đã duyệt gia hạn không yêu cầu ký số, bản nháp sẵn sàng gửi khách xác nhận.",
            createdDaysAgo: 3,
        },
        // Provider 26 (EXTERNAL_SERVICE - support@vinhomes.vn)
        { reqNum: 21, contractNum: 136, extendMonths: 12, status: "PENDING", createdDaysAgo: 1 },
        { reqNum: 22, contractNum: 183, extendMonths: 6, status: "PENDING", createdDaysAgo: 2 },
        { reqNum: 23, contractNum: 185, extendMonths: 12, status: "PENDING", createdDaysAgo: 3 },
        {
            reqNum: 24,
            contractNum: 223,
            extendMonths: 12,
            status: "APPROVED",
            resultingContractNum: 224,
            resultingContractRevision: 1,
            reviewedAt: utcDateOffset(-2),
            decisionNote: "Đã duyệt gia hạn gói dịch vụ ngoài 12 tháng, tạo bản nháp HD-DV-REN-NEW-DRAFT-224.",
            createdDaysAgo: 4,
        },
        {
            reqNum: 25,
            contractNum: 225,
            extendMonths: 6,
            status: "APPROVED",
            resultingContractNum: 226,
            resultingContractRevision: 2,
            reviewedAt: utcDateOffset(-3),
            decisionNote: "Đã hoàn tất xác nhận HĐ dịch vụ gia hạn HD-DV-REN-NEW-WAIT-226, chờ ngày hiệu lực.",
            createdDaysAgo: 6,
        },
        {
            reqNum: 26,
            contractNum: 227,
            extendMonths: 12,
            status: "REJECTED",
            reviewedAt: utcDateOffset(-1),
            decisionNote: "Nhà cung cấp điều chỉnh biểu phí gói dịch vụ định kỳ, vui lòng tạo hợp đồng gói mới.",
            createdDaysAgo: 4,
        },
        {
            reqNum: 27,
            contractNum: 228,
            extendMonths: 6,
            status: "EXPIRED",
            decisionNote: "Yêu cầu gia hạn dịch vụ đã quá hạn do hợp đồng gốc hết hiệu lực.",
            createdDaysAgo: 16,
        },
        {
            reqNum: 28,
            contractNum: 229,
            extendMonths: 12,
            status: "CANCELLED",
            decisionNote: "Khách hàng hủy yêu cầu gia hạn gói dịch vụ tiện ích.",
            createdDaysAgo: 25,
        },
        // Provider 2 (Tenant isolation test - không hiển thị với support@vinhomes.vn)
        { reqNum: 29, contractNum: 19, extendMonths: 6, status: "PENDING", createdDaysAgo: 2 },
    ];

    const renewalRequestRows = renewalRequestSeeds.map((item) => {
        const cId = contract(item.contractNum);
        const meta = renewalContractMetaMap.get(cId);
        if (!meta || !meta.endDate) {
            throw new Error(`Missing contract metadata or endDate for contract(${item.contractNum})`);
        }
        const currentEndDate = new Date(Date.UTC(
            meta.endDate.getUTCFullYear(),
            meta.endDate.getUTCMonth(),
            meta.endDate.getUTCDate(),
        ));
        const requestedEndDate = item.requestedEndDateOverride ?? addMonthsUtc(currentEndDate, item.extendMonths);
        const expectedContractRevision = item.expectedContractRevisionOverride ?? meta.revision;
        const expectedContractRevisionId = item.expectedContractRevisionOverride !== undefined ? null : (meta.revisionId ?? null);
        return {
            id: renewalRequestId(item.reqNum),
            contractId: cId,
            customerId: meta.customerId,
            providerId: meta.providerId,
            currentEndDate,
            requestedEndDate,
            expectedContractRevision,
            expectedContractRevisionId,
            status: item.status,
            resultingContractId: item.resultingContractNum ? contract(item.resultingContractNum) : null,
            resultingContractRevision: item.resultingContractRevision ?? null,
            reviewedAt: item.reviewedAt ?? null,
            decisionNote: item.decisionNote ?? null,
            createdAt: utcDateOffset(-item.createdDaysAgo),
            updatedAt: item.reviewedAt ?? utcDateOffset(-item.createdDaysAgo),
        };
    });

    await prisma.contractRenewalRequest.createMany({ data: renewalRequestRows, skipDuplicates: true });

    console.log(`✅ Seed Contract Service thành công:`);
    console.log(`   - ${contractInserts.length + scenarioContracts.length + renewalParentSpecs.length + renewalChildSpecs.length} Hợp đồng (bao gồm ${renewalParentSpecs.length + renewalChildSpecs.length} hợp đồng mẫu gia hạn cho support@vinhomes.vn).`);
    console.log(`   - ${renewalRequestRows.length} Yêu cầu gia hạn hợp đồng (Provider 1: 15, Provider 26: 8, Provider 2 cách ly tenant: 1).`);
    console.log(`   - ${contractFileInserts.length} + ${scenarioContracts.filter((s) => s.fileNum).length} File PDF ký kết kèm SHA-256 hash (gồm 2 file cố tình sai hash để test Tamper).`);
    console.log(`   - ${billingPeriodInserts.length} Kỳ thanh toán định kỳ.`);
    console.log(`   - ${contractTermInserts.length} Điều khoản pháp lý gắn hợp đồng.`);
    console.log(`   - ${caseInserts.length} Vụ vi phạm (Đủ 4 trạng thái, có bằng chứng, chế tài, khóa quyền hết hạn để test auto-lift & khiếu nại).`);
    console.log(`   - ${triggerDefinitionsData.length} Trigger Definitions & Trigger Versions v1 (29 Triggers đủ 8 lớp).`);
    console.log(`   - 2 LegalHolds (1 ACTIVE chặn PII Purge, 1 RELEASED) & TriggerExecutions đa trạng thái (AWAITING_APPROVAL, SCHEDULED, PAUSED_DISPUTE, FAILED_RETRYABLE, SUCCEEDED).`);
}

main()
    .catch((e) => {
        console.error("❌ Lỗi seed Contract Service:", e);
        process.exit(1);
    })
    .finally(() => prisma.$disconnect());
