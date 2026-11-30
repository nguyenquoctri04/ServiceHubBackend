/**
 * Official Gemini Tools & Function Calling Configurations
 *
 * Official Docs: https://ai.google.dev/docs/function_calling
 */

export const SEARCH_AGENT_TOOLS = [
  {
    function_declarations: [
      {
        name: 'query_provider_data',
        description:
          'Tra cứu dữ liệu vận hành tổng quát của Provider trên 8 phân hệ (Hợp đồng, Bất động sản/Phòng, Hóa đơn/Công nợ, Điện nước, Vi phạm/Tranh chấp, Danh sách đen, Dịch vụ tiện ích, Doanh thu tài chính).',
        parameters: {
          type: 'OBJECT',
          properties: {
            domain: {
              type: 'STRING',
              enum: [
                'CONTRACTS',
                'PROPERTIES_ROOMS',
                'BILLING_INVOICES',
                'METERS_READINGS',
                'VIOLATIONS_DISPUTES',
                'CUSTOMERS_BLACKLIST',
                'SERVICES_CATALOG',
                'FINANCIAL_REVENUE',
              ],
              description:
                'Phân hệ nghiệp vụ cần truy xuất: CONTRACTS (hợp đồng: tra cứu hợp đồng theo tên dịch vụ, số khách đang dùng hoặc đã dùng dịch vụ, hoặc theo trạng thái ACTIVE, TERMINATED, DRAFT...), PROPERTIES_ROOMS (phòng, nhà), BILLING_INVOICES (hóa đơn, công nợ, khách nợ nhiều nhất, phòng chưa đóng tiền), METERS_READINGS (điện nước), VIOLATIONS_DISPUTES (vi phạm của khách & khiếu nại tố cáo Provider), CUSTOMERS_BLACKLIST (danh sách đen), SERVICES_CATALOG (gói dịch vụ, thống kê dịch vụ: dịch vụ nào nhiều người dùng nhất, lượng khách đăng ký từng dịch vụ, bảng giá), FINANCIAL_REVENUE (doanh thu tài chính: tổng doanh thu từ đầu đến hiện tại/lũy kế, doanh thu tháng này, số tiền còn nợ/chưa thu, số dư khả dụng).',
            },
            queryType: {
              type: 'STRING',
              enum: ['SEARCH', 'DETAILS', 'STATISTICS', 'LIST_FILTER'],
              description: 'Loại thao tác tra cứu: SEARCH (tìm kiếm), DETAILS (chi tiết), STATISTICS (thống kê tổng hợp, tỷ lệ, xếp hạng, người dùng nhiều nhất), LIST_FILTER (lọc)',
            },
            keyword: {
              type: 'STRING',
              description:
                'Từ khóa tìm kiếm (số phòng, mã hợp đồng, mã hóa đơn, tên dịch vụ hoặc token định danh [[TENANT_...]], [[PHONE_...]], [[EMAIL_...]], [[CCCD_...]]...)',
            },
            filters: {
              type: 'OBJECT',
              properties: {
                status: {
                  type: 'STRING',
                  description:
                    'Trạng thái cần lọc: DRAFT (yêu cầu mới/chờ xử lý), PENDING_SIGNATURE (chờ ký số), PENDING_PAYMENT (chờ thanh toán), ACTIVE (đang hiệu lực), EXPIRED (hết hạn), TERMINATED (đã chấm dứt), CANCELLED (đã hủy), REPORTED (mới báo cáo), UNPAID (chưa thanh toán)...',
                },
                reportType: {
                  type: 'STRING',
                  enum: ['REPORTED_AGAINST_ME', 'REPORTED_BY_ME'],
                  description:
                    'Phân định khiếu nại vi phạm: REPORTED_AGAINST_ME (Bạn/Tôi bị khiếu nại/báo cáo bởi khách hàng), REPORTED_BY_ME (vi phạm quy định do khách hàng gây ra)',
                },
                timeRange: {
                  type: 'STRING',
                  enum: ['ALL_TIME', 'THIS_MONTH'],
                  description:
                    'Khoảng thời gian doanh thu: ALL_TIME (tổng doanh thu của doanh nghiệp từ đầu đến hiện tại / lũy kế / từ trước đến nay), THIS_MONTH (doanh thu tháng này / hàng tháng)',
                },
              },
              description: 'Bộ lọc trạng thái và phân loại an toàn',
            },
          },
          required: ['domain', 'queryType'],
        },
      },
      {
        name: 'get_customer_active_services',
        description:
          'Tra cứu các dịch vụ cụ thể và hợp đồng đang hoạt động của một khách hàng (dùng tên hoặc token [[TENANT_...]], [[PHONE_...]], [[CCCD_...]]). Bắt buộc gọi công cụ này khi người dùng hỏi khách hàng đang dùng dịch vụ gì hoặc hợp đồng nào.',
        parameters: {
          type: 'OBJECT',
          properties: {
            customerKeyword: {
              type: 'STRING',
              description:
                'Tên hoặc mã token định danh của khách hàng (ví dụ: [[TENANT_1]], Nguyễn Văn An...)',
            },
          },
          required: ['customerKeyword'],
        },
      },
      {
        name: 'get_customer_violations_and_disputes',
        description:
          'Tra cứu lịch sử vi phạm hợp đồng, khiếu nại hoặc tranh chấp của một khách hàng (dùng tên hoặc token [[TENANT_...]]). Bắt buộc gọi công cụ này khi người dùng hỏi khách hàng có vi phạm gì không, có tranh chấp hoặc phạt gì không.',
        parameters: {
          type: 'OBJECT',
          properties: {
            customerKeyword: {
              type: 'STRING',
              description:
                'Tên hoặc mã token định danh của khách hàng (ví dụ: [[TENANT_1]], Nguyễn Văn An...)',
            },
          },
          required: ['customerKeyword'],
        },
      },
      {
        name: 'get_customer_billing_status',
        description:
          'Tra cứu trạng thái hóa đơn, công nợ hoặc các khoản phí chưa thanh toán của một khách hàng.',
        parameters: {
          type: 'OBJECT',
          properties: {
            customerKeyword: {
              type: 'STRING',
              description:
                'Tên hoặc mã token định danh của khách hàng (ví dụ: [[TENANT_1]], Nguyễn Văn An...)',
            },
          },
          required: ['customerKeyword'],
        },
      },
      {
        name: 'get_room_and_property_status',
        description:
          'Tra cứu thông tin chi tiết một phòng (số phòng như P.101, 101, 302...), trạng thái phòng (trống hay có khách thuê) và hợp đồng thuê phòng đó.',
        parameters: {
          type: 'OBJECT',
          properties: {
            roomNumber: {
              type: 'STRING',
              description: 'Số phòng cần tra cứu (ví dụ: 101, P.101, 302...)',
            },
          },
          required: ['roomNumber'],
        },
      },
    ],
  },
];

/**
 * Official Gemini toolConfig for Turn 1:
 * Enforces calling at least one tool so model is constrained to query actual database facts
 * instead of generating hallucinatory or ungrounded responses.
 */
export const TOOL_CONFIG_FORCED_ANY = {
  function_calling_config: {
    mode: 'ANY',
  },
};

/**
 * Official Gemini toolConfig for Turn 2:
 * Disables function calling completely so model is forced to synthesize text output.
 */
export const TOOL_CONFIG_FORCED_NONE = {
  function_calling_config: {
    mode: 'NONE',
  },
};

