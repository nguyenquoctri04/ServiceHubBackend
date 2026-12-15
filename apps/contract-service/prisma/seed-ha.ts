import { PrismaClient } from "@prisma/client-contract";

const prisma = new PrismaClient();
const now = new Date();

const contractTemplateId = (n: number) => `7c000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const templateVariableId = (n: number) => `7d000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const termId = (n: number) => `74000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const violationRuleId = (n: number) => `76000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const triggerDefinitionId = (n: number) => `7e000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const triggerVersionId = (n: number) => `7f000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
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
    { code: "TRIG_POST_EXPIRY_GRACE", name: "Khóa quyền tạo biên bản cọc sau 30 ngày", class: "EXPIRY" as const, source: "cron.daily", action: "LOCK_DEPOSIT_DISPUTE", risk: "LOW" as const, desc: "Khóa quyền lập biên bản vi phạm mới sau 30 ngày kể từ ngày hết hạn." },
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

async function main() {
    console.log("--> Seeding Contract Service registration configuration...");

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
        data: contractTemplates.map((template) => ({
            id: template.id,
            providerId: template.providerId,
            name: template.name,
            description: template.description,
            content: template.content,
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

    await prisma.violationRule.createMany({
        data: violationRulesData.map((rule) => ({
            id: violationRuleId(rule.id),
            name: rule.name,
            description: rule.desc,
            targetType: rule.target,
            isActive: true,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    console.log(
        `Seeded ${activeTerms.length} terms, ${contractTemplates.length} templates, ${templateVariables.length} template variables, and ${violationRulesData.length} violation rules.`,
    );
    await prisma.triggerDefinition.createMany({
        data: triggerDefinitionsData.map((trigger, idx) => ({
            id: triggerDefinitionId(idx + 1),
            code: trigger.code,
            name: trigger.name,
            description: trigger.desc,
            triggerClass: trigger.class,
            eventSource: trigger.source,
            defaultAction: trigger.action,
            riskLevel: trigger.risk,
            isActive: true,
            createdAt: now,
            updatedAt: now,
        })),
        skipDuplicates: true,
    });

    await prisma.triggerVersion.createMany({
        data: triggerDefinitionsData.map((trigger, idx) => ({
            id: triggerVersionId(idx + 1),
            triggerDefinitionId: triggerDefinitionId(idx + 1),
            version: 1,
            conditionAst: { "==": [{ var: "triggerCode" }, trigger.code] },
            actionConfig: { action: trigger.action, defaultRisk: trigger.risk },
            effectiveFrom: now,
            status: "EFFECTIVE" as const,
            createdAt: now,
        })),
        skipDuplicates: true,
    });
}

main()
    .catch((error) => {
        console.error("Contract Service seed failed:", error);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
