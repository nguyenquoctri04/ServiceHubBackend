# ServiceHub: hóa đơn định kỳ và hóa đơn tất toán

Tài liệu này mô tả hai luồng hóa đơn hiện có trong source backend. Hóa đơn định kỳ chạy bằng cron; hóa đơn tất toán được xử lý khi Billing nhận sự kiện hợp đồng hết hạn. Billing lấy thông tin hợp đồng qua RPC nội bộ của Contract Service, không truy vấn chéo database.

## 1. Thành phần tham gia

- **Contract Service:** quản lý hợp đồng, ngày hiệu lực, dịch vụ gắn vào hợp đồng và các kỳ `BillingPeriod`; cung cấp snapshot hợp đồng qua RPC.
- **Catalog Service:** cung cấp giá và quy tắc tính phí dịch vụ qua RPC.
- **Billing Service:** tính tiền, tạo hóa đơn, ghi nhận thanh toán và kết quả các lần chạy cron.
- **Admin/Provider/Customer:** theo dõi hóa đơn trên các giao diện tương ứng. Trang admin theo dõi cron chỉ hiển thị lịch sử và trạng thái, không kích hoạt chạy thủ công.

## 2. Hóa đơn dịch vụ định kỳ

### Lịch chạy

`RecurringInvoiceWorker` được đăng ký trong `InvoicesModule` của Billing Service.

- Khi Billing khởi động, worker chờ 30 giây rồi chạy lượt `STARTUP` để bù các kỳ đến hạn.
- Sau đó worker quét mỗi phút bằng biểu thức `0 * * * * *`. Đây là nhịp kiểm tra; ngày và kỳ tính tiền vẫn được căn theo ngày hiệu lực hợp đồng và chu kỳ dịch vụ, không theo mốc 02:15.
- `RECURRING_INVOICE_CRON_ENABLED=false` tắt cả lượt khởi động lẫn cron.
- Mỗi lượt chạy ghi lại số kỳ quét, tạo, bỏ qua, lỗi và trạng thái để admin theo dõi.

### Lấy kỳ và tính phí

1. Billing gọi Contract Service bằng RPC `GET_DUE_RECURRING_BILLING_PERIODS`.
2. Contract Service chọn hợp đồng `ACTIVE` hoặc `EXPIRED`, không bị tạm dừng; dùng `startDate` và chu kỳ dịch vụ để tạo/lấy các kỳ `BillingPeriod`.
3. Candidate trả về kỳ cần lập hóa đơn, kỳ liền trước, dịch vụ trong hợp đồng và `roomId` nếu là hợp đồng thuê phòng.
4. Billing gọi Catalog Service để lấy giá và quy tắc tính phí.
5. Khoản cố định được tính cho kỳ hiện tại. Khoản tính theo lượng dùng lấy mức tiêu thụ từ `ServiceUsage` thuộc kỳ liền trước.
6. Với thuê phòng, hóa đơn kỳ mới có tiền phòng kỳ mới và các khoản tiện ích đo theo lượng dùng của kỳ trước, nếu các dịch vụ đó nằm trong cùng hợp đồng.
7. Hóa đơn được tạo trạng thái `UNPAID`, purpose `SERVICE`, gắn với hợp đồng và kỳ hiện tại.

### Chống lập trùng và tiền phòng đầu kỳ

- Trước khi tạo, Billing kiểm tra đã có hóa đơn gắn với `BillingPeriod` chưa; có rồi thì bỏ qua.
- Với kỳ đầu của hợp đồng thuê phòng, worker tìm hóa đơn đã thanh toán, chưa gắn `BillingPeriod`, có dòng dịch vụ của hợp đồng. Dòng tiền phòng đã trả được loại khỏi hóa đơn mới để tránh thu trùng.
- Hóa đơn cọc có purpose `CONTRACT_DEPOSIT` và không có dòng dịch vụ tiền phòng nên không được coi là tiền thuê đã thanh toán.
- Việc nhận diện hóa đơn đầu kỳ cần đúng `contractId` và `servicePriceId`.
- Nếu dịch vụ đo theo lượng dùng không có usage dương trong kỳ trước, dòng dịch vụ đó hiện bị bỏ qua; các khoản khác vẫn có thể được lập.

## 3. Hóa đơn tất toán

### Kích hoạt và lấy dữ liệu

Đây **không phải cron**. Khi trigger hết hạn chuyển hợp đồng từ `ACTIVE` sang `EXPIRED`, Contract Service phát `contract.expired.v1`. Billing nhận sự kiện trên queue và gọi RPC `GET_CONTRACT_SETTLEMENT_CONTEXT` sang Contract Service. Hệ thống tự xử lý khi sự kiện đến; admin không tạo hóa đơn thủ công.

Contract Service trả dữ liệu hợp đồng, dịch vụ, kỳ cuối và giá/quy tắc lấy từ Catalog. Billing chỉ truy vấn dữ liệu thuộc Billing Service của mình như usage, hóa đơn và ledger.

### Tính khoản cuối kỳ

1. Billing lấy `BillingPeriod` cuối và `ServiceUsage` gắn với kỳ đó.
2. Billing lấy các dòng hóa đơn đã có cho kỳ cuối. Dịch vụ đã được lập hóa đơn trong kỳ này bị loại để không tính trùng.
3. **Thuê phòng (`roomId` tồn tại):** chỉ tính dịch vụ định kỳ theo lượng dùng (ví dụ điện/nước) trong kỳ cuối; không tính lại tiền phòng.
4. **Dịch vụ khác:** tính các dịch vụ định kỳ còn thiếu ở kỳ cuối theo quy tắc giá và usage.
5. Tổng các khoản chưa lập hóa đơn là tổng tất toán trước khi trừ cọc.

### Đối trừ cọc và tạo hóa đơn

- Tiền cọc khả dụng lấy từ ledger `type=DEPOSIT`, `status=SUCCEEDED`, thuộc hợp đồng có hóa đơn `purpose=CONTRACT_DEPOSIT`. Hóa đơn cọc chưa thanh toán không được tính.
- Nếu tổng tất toán lớn hơn cọc đã thu, Billing tạo hóa đơn `UNPAID`, purpose `CONTRACT_SETTLEMENT`, với số tiền bằng phần còn thiếu.
- Nếu cọc dư, code chỉ đặt comment `====== Hoàn tiền cọc ở đây ======`; teammate sẽ làm xử lý hoàn tiền.
- Nếu cọc bằng đúng tổng tất toán thì không tạo hóa đơn bổ sung, cũng không có số dư cọc.
- Billing kiểm tra hóa đơn `CONTRACT_SETTLEMENT` đã tồn tại và dùng Inbox để chống xử lý lặp sự kiện.

## 4. Liên hệ với kiểm tra công nợ và hoàn cọc

API `CONTRACT_INVOICE_SETTLEMENT_STATUS` đếm các hóa đơn của hợp đồng. Hóa đơn tất toán `UNPAID` làm hợp đồng chưa được coi là đã thanh toán hết; sau khi hóa đơn được trả, nó được tính vào kết quả kiểm tra công nợ.

Trigger hoàn cọc hiện hữu không bị sửa. Nhánh cọc dư mới chưa kết nối số dư còn lại với yêu cầu hoàn cọc tự động. Teammate cần hoàn thiện phần đó và phối hợp với luồng hiện tại để tránh hoàn toàn bộ cọc sau khi một phần đã được dùng cho khoản tất toán.

## 5. Trạng thái triển khai và lưu ý

- Đã thêm `CONTRACT_SETTLEMENT` vào enum `InvoicePurpose` của Billing và generate Prisma Client. Chưa push/migrate schema lên database; cần đồng bộ database trước khi chạy code mới.
- Queue Billing đã được cấu hình nhận `contract.expired.v1`.
- Backend build và các test Billing/Contract liên quan đã chạy qua. Chưa có test chuyên biệt bao phủ handler tất toán end-to-end.
- Tất toán phụ thuộc trigger hết hạn phát sự kiện, Contract API trả snapshot/kỳ cuối, Catalog trả được thông tin giá, usage kỳ cuối có dữ liệu và tiền cọc có ledger thành công.

## 6. File source liên quan

- Cron định kỳ: `apps/billing-service/src/invoices/recurring-invoice.worker.ts`
- Lấy kỳ định kỳ và snapshot tất toán: `apps/contract-service/src/contracts/customer.contracts.service.ts`
- Controller Contract RPC: `apps/contract-service/src/contracts/customer.contracts.controller.ts`
- Billing nhận event/tính và tạo hóa đơn: `apps/billing-service/src/invoices/invoices.controller.ts`, `apps/billing-service/src/invoices/billing-domain-events.consumer.ts`
- RPC pattern: `libs/common/src/constants/customer.patterns.ts`
- RabbitMQ binding: `libs/common/src/rabbitmq/rabbitmq-topology.service.ts`
- Enum: `apps/billing-service/prisma/schema.prisma`
