import {
  deduplicateTermsForRendering,
  findTermOverlapWithTemplate,
  isPartySectionHeading,
  parseTermTitleAndBody,
} from './contract-clause-dedup.util';

describe('contract-clause-dedup.util', () => {
  const vn01TemplateContent = {
    templateCode: 'VN-01',
    sections: [
      {
        title: 'CĂN CỨ PHÁP LÝ XÁC LẬP',
        content:
          '- Căn cứ Bộ luật Dân sự số 91/2015/QH13; Luật Nhà ở số 27/2023/QH15; Luật Giao dịch điện tử số 20/2023/QH15.',
      },
      {
        title: 'BÊN CHO THUÊ (BÊN A)',
        content: 'Tên tổ chức/cá nhân: {{provider_name}}',
      },
      {
        title: 'ĐIỀU 1. ĐỐI TƯỢNG VÀ HIỆN TRẠNG NHÀ Ở CHO THUÊ (Điều 161 Luật Nhà ở 2023)',
        content:
          '1. Bên A đồng ý cho thuê phòng số {{room_number}}.\n2. Mục đích thuê: Dùng để ở và sinh hoạt cá nhân hợp pháp của Bên B. Không được sử dụng vào mục đích kinh doanh trái phép, không tàng trữ chất cấm, vật liệu dễ cháy nổ.',
      },
      {
        title: 'ĐIỀU 3. GIÁ THUÊ, TIỀN ĐẶT CỌC VÀ PHƯƠNG THỨC THANH TOÁN (Điều 328, 481 BLDS 2015)',
        content:
          '1. Giá thuê nhà ở: {{monthly_amount}} VNĐ/tháng.\n2. Tiền đặt cọc bảo đảm: {{deposit_amount}} VNĐ. Tiền cọc được hoàn trả trong vòng 15 ngày.\n3. Kỳ thanh toán: Hàng tháng từ ngày 01 đến ngày 05.',
      },
      {
        title: 'ĐIỀU 4. QUYỀN VÀ NGHĨA VỤ CỦA CÁC BÊN (Điều 476, 477, 479 BLDS 2015 & Luật Nhà ở 2023)',
        content:
          '1. Bên A bảo đảm quyền sử dụng riêng tư, an toàn cho Bên B.\n2. Bên B có nghĩa vụ thanh toán đúng hạn, tuân thủ quy định PCCC và giữ trật tự sau 22h00 đêm.',
      },
      {
        title: 'ĐIỀU 5. ĐƠN PHƯƠNG CHẤM DỨT, THỜI HẠN KHẮC PHỤC (CURE PERIOD) VÀ TRẦN PHẠT VI PHẠM (Điều 301 Luật Thương mại 2005)',
        content:
          '1. Bên muốn chấm dứt hợp đồng trước hạn phải thông báo trước ít nhất 30 ngày.\n2. Thời hạn khắc phục (Cure Period): 10 ngày.\n3. Tổng mức phạt vi phạm không vượt quá 8% giá trị phần nghĩa vụ bị vi phạm.',
      },
      {
        title: 'ĐIỀU 6. BẢO VỆ DỮ LIỆU CÁ NHÂN VÀ GIÁ TRỊ PHÁP LÝ HỢP ĐỒNG ĐIỆN TỬ (NĐ 13/2023/NĐ-CP & Luật GDĐT 2023)',
        content:
          '1. Thông tin cá nhân của các bên được bảo mật tuyệt đối theo Nghị định 13/2023/NĐ-CP.\n2. Hợp đồng điện tử có chữ ký số xác thực và mã băm SHA-256 có giá trị pháp lý tương đương văn bản giấy.',
      },
    ],
  };

  it('detects overlapping standard terms covered by VN-01 template without false positives on distinct terms', () => {
    const terms = [
      {
        id: 't1',
        content: 'Điều 1 (Căn cứ pháp lý xác lập): Căn cứ Bộ luật Dân sự số 91/2015/QH13 và Luật Nhà ở 2023.',
      },
      {
        id: 't2',
        content:
          'Điều 2 (Mục đích thuê và sử dụng tài sản): Bên Thuê cam kết sử dụng phòng ở đúng công năng để ở và sinh hoạt hợp pháp, không kinh doanh trái phép hoặc tàng trữ chất cấm, chất cháy nổ.',
      },
      {
        id: 't3',
        content: 'Điều 3 (Giá thuê và phương thức thanh toán): Tiền thuê thanh toán từ ngày 01 đến ngày 05 hàng tháng.',
      },
      {
        id: 't4',
        content: 'Điều 4 (Tiền đặt cọc bảo đảm thực hiện hợp đồng): Bên Thuê thanh toán tiền đặt cọc 01 đến 02 tháng.',
      },
      {
        id: 't5',
        content:
          'Điều 5 (Bàn giao, nghiệm thu và bảo quản tài sản): Không tự ý sửa chữa, khoan đục, thay đổi màu sơn hoặc kết cấu phòng khi chưa có văn bản đồng ý của Bên Cho Thuê.',
      },
      {
        id: 't6',
        content: 'Điều 6 (Quyền và nghĩa vụ của Bên Cho Thuê): Bảo đảm quyền sử dụng riêng tư, sửa chữa hư hỏng kết cấu lớn.',
      },
      {
        id: 't7',
        content: 'Điều 7 (Quyền và nghĩa vụ Bên Thuê & Trật tự an toàn PCCC): Tuân thủ PCCC, không gây tiếng ồn sau 22h00.',
      },
      {
        id: 't8',
        content: 'Điều 8 (Bảo vệ dữ liệu cá nhân theo Nghị định 13/2023/NĐ-CP): Bảo mật tuyệt đối thông tin CCCD, SĐT.',
      },
      {
        id: 't9',
        content:
          'Điều 9 (Sự kiện bất khả kháng theo Điều 156 Bộ luật Dân sự 2015): Khi xảy ra thiên tai, dịch bệnh khách quan làm gián đoạn hợp đồng, các bên được tạm hoãn nghĩa vụ.',
      },
      {
        id: 't10',
        content: 'Điều 10 (Đơn phương chấm dứt và Trần phạt vi phạm theo Luật Thương mại): Báo trước 30 ngày, phạt tối đa 8%.',
      },
      {
        id: 't11',
        content: 'Điều 11 (Cơ chế khắc phục vi phạm Cure Period và Giải quyết tranh chấp): Thời hạn khắc phục 10 ngày.',
      },
      {
        id: 't12',
        content: 'Điều 12 (Giá trị pháp lý của Hợp đồng điện tử): Có chữ ký số xác thực và mã băm SHA-256.',
      },
      {
        id: 't13',
        content: 'Điều 13 (Quy định nuôi thú cưng): Bên Thuê không được nuôi chó mèo trong phòng trọ.',
      },
    ];

    const matchedIds = terms
      .filter((t) => Boolean(findTermOverlapWithTemplate(t, vn01TemplateContent)))
      .map((t) => t.id);

    expect(matchedIds).toEqual(['t1', 't2', 't3', 't4', 't6', 't7', 't8', 't10', 't11', 't12']);

    const remainingIds = deduplicateTermsForRendering(terms, vn01TemplateContent).map((t) => t.id);
    expect(remainingIds).toEqual(['t5', 't9', 't13']);
  });

  it('supports explicit includedTermIds metadata and JSON string template content', () => {
    const stringTemplate = JSON.stringify({
      includedTermIds: ['custom-term-1'],
      sections: [{ title: 'ĐIỀU 1. PHẠM VI', content: 'Thực hiện vệ sinh định kỳ.' }],
    });

    expect(
      findTermOverlapWithTemplate(
        { id: 'custom-term-1', content: 'Điều bổ sung: Thỏa thuận đặc biệt' },
        stringTemplate,
      )?.reason,
    ).toBe('EXPLICIT_ID');
  });

  it('deduplicates identical term contents and handles malformed or null templates safely', () => {
    const terms = [
      { id: 'a', content: 'Điều 1 (Quy định thú cưng): Không nuôi thú cưng.' },
      { id: 'b', content: 'Điều 9 (Quy định thú cưng): Không nuôi thú cưng.' },
    ];

    expect(deduplicateTermsForRendering(terms, null).map((t) => t.id)).toEqual(['a']);
    expect(deduplicateTermsForRendering(terms, '{invalid-json').map((t) => t.id)).toEqual(['a']);
  });

  it('parses term title and body cleanly', () => {
    expect(parseTermTitleAndBody('Điều 9 (Sự kiện bất khả kháng): Tạm hoãn nghĩa vụ.')).toEqual({
      title: 'Sự kiện bất khả kháng',
      body: 'Tạm hoãn nghĩa vụ.',
    });
  });

  it('distinguishes party header sections from numbered rights/obligations clauses', () => {
    expect(isPartySectionHeading('THÔNG TIN CÁC BÊN')).toBe(true);
    expect(isPartySectionHeading('BÊN CHO THUÊ (BÊN A)')).toBe(true);
    expect(isPartySectionHeading('BÊN THUÊ (BÊN B)')).toBe(true);
    expect(isPartySectionHeading('ĐIỀU 4. QUYỀN VÀ NGHĨA VỤ CỦA CÁC BÊN')).toBe(false);
  });
});
