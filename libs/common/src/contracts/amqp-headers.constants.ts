export const HTTP_HEADERS = {
  IDEMPOTENCY_KEY: 'idempotency-key',          // Header chuẩn (RFC 9651 Structured Field String qua Gateway Adapter — D-16)
  LEGACY_IDEMPOTENCY_KEY: 'x-idempotency-key', // Alias tạm thời; nếu có cả 2 mà khác giá trị -> 400
  TRACEPARENT: 'traceparent',                  // W3C 00-<32hex>-<16hex>-<2hex>
  TRACESTATE: 'tracestate',
  TRACE_ID_RESPONSE: 'x-trace-id',             // Expose qua CORS exposedHeaders
  DEGRADED_RESPONSE: 'x-servicehub-degraded',  // Expose qua CORS exposedHeaders
  RETRY_AFTER: 'retry-after',                  // Bắt buộc SỐ GIÂY NGUYÊN theo RFC 9110
  LOCATION: 'location',                        // /api/operations/{owner}/{jobId} cho 202 Accepted (D-10)
} as const;

// D-10: Static allowlist duy nhất tại API Gateway — cấm caller truyền tên service/exchange tùy ý
export const OPERATION_OWNER_ALLOWLIST = {
  contracts: 'CONTRACT_SERVICE',
  billing: 'BILLING_SERVICE',
  identity: 'IDENTITY_SERVICE',
  signatures: 'SIGNATURE_SERVICE',
} as const;

export type OperationOwnerKey = keyof typeof OPERATION_OWNER_ALLOWLIST;

export const AMQP_HEADERS = {
  PUBLISH_ATTEMPT_ID: 'x-publish-attempt-id',  // Correlate basic.return (sinh mới mỗi attempt)
  TRACEPARENT: 'traceparent',                  // Re-inject với spanId mới ở mỗi hop/retry
  TRACESTATE: 'tracestate',
  DELIVERY_ATTEMPT: 'x-sh-delivery-attempt',   // Đếm retry phía consumer bởi RetryHandoffService
  FAILURE_REASON: 'x-sh-failure-reason',       // Ghi lý do khi đẩy DLQ (redacted)
  MESSAGE_KIND: 'x-sh-message-kind',           // 'EVENT' | 'COMMAND'
} as const;
