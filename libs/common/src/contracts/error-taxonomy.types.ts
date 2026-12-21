export type OperationOutcome = 'EXECUTED' | 'NOT_EXECUTED' | 'UNKNOWN';
export type FailureClass = 'TRANSIENT' | 'PERMANENT' | 'SECURITY' | 'UNKNOWN';

export enum ServiceHubErrorCode {
  // Replay & Security (D-09)
  REPLAY_DETECTED = 'REPLAY_DETECTED',                         // HTTP 409 Conflict (FE không refresh JWT, không retry)
  INVALID_SIGNATURE = 'INVALID_SIGNATURE',                     // HTTP 401 Unauthorized
  AUTHENTICATION_FAILED = 'AUTHENTICATION_FAILED',             // HTTP 401 Unauthorized
  REPLAY_STORE_UNAVAILABLE = 'REPLAY_STORE_UNAVAILABLE',       // HTTP 503 (Redis lỗi ở chế độ fail-closed D-07)
  AUTH_FRESHNESS_UNAVAILABLE = 'AUTH_FRESHNESS_UNAVAILABLE',   // HTTP 503 (JwtStrategy fail-closed D-08)
  UNAUTHORIZED_EVENT_SOURCE = 'UNAUTHORIZED_EVENT_SOURCE',     // Security / Quarantine
  // Idempotency (Quyết định 3 & D-16)
  IDEMPOTENCY_IN_PROGRESS = 'IDEMPOTENCY_IN_PROGRESS',         // HTTP 409 Conflict (phân biệt với REPLAY_DETECTED bằng errorCode!)
  IDEMPOTENCY_KEY_REUSED = 'IDEMPOTENCY_KEY_REUSED',           // HTTP 422 Unprocessable Content
  IDEMPOTENCY_HEADER_CONFLICT = 'IDEMPOTENCY_HEADER_CONFLICT', // HTTP 400 Bad Request
  // Rate limit, Transport & DB
  RATE_LIMIT_EXCEEDED = 'RATE_LIMIT_EXCEEDED',                 // HTTP 429 Too Many Requests
  OPERATION_OUTCOME_UNKNOWN = 'OPERATION_OUTCOME_UNKNOWN',     // HTTP 503/504
  NOT_EXECUTED = 'NOT_EXECUTED',                               // HTTP 503
  DEADLINE_EXCEEDED = 'DEADLINE_EXCEEDED',                     // HTTP 504
  DEPENDENCY_UNAVAILABLE = 'DEPENDENCY_UNAVAILABLE',           // HTTP 503
  DATABASE_UNAVAILABLE = 'DATABASE_UNAVAILABLE',               // HTTP 503
  RESOURCE_IN_USE = 'RESOURCE_IN_USE',                         // HTTP 409 (P2003 DELETE)
  INVALID_REFERENCE = 'INVALID_REFERENCE',                     // HTTP 400 (P2003 CREATE/UPDATE)
  JOB_EXPIRED = 'JOB_EXPIRED',                                 // RequestJob quá expires_at -> FAILED_FINAL
  VALIDATION_FAILED = 'VALIDATION_FAILED',                     // HTTP 400
  NOT_FOUND = 'NOT_FOUND',                                     // HTTP 404
  CONFLICT = 'CONFLICT',                                       // HTTP 409
  FORBIDDEN = 'FORBIDDEN',                                     // HTTP 403
  INTERNAL_ERROR = 'INTERNAL_ERROR',                           // HTTP 500
}

export interface ProblemDetailsResponse {
  // RFC 9457 core
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  // ServiceHub extensions
  errorCode: ServiceHubErrorCode | string;
  retryable: boolean;
  retryAfterMs?: number; // HTTP header Retry-After = Math.max(1, Math.ceil(retryAfterMs / 1000))
  outcome?: OperationOutcome;
  traceId: string;
  // Legacy backward-compatibility fields cho ServiceHub_FE trong giai đoạn chuyển đổi
  success: false;
  data: null;
  message: string;
}

// Chuẩn hóa duy nhất cho cả BFF (Track A) lẫn Local Projection/Service (Track C)
export interface DegradedMeta {
  degraded: boolean;
  stale?: boolean;                     // true khi đọc từ Local Projection / cache có lag vượt ngưỡng
  lastSyncedAt?: string | null;        // ISO-8601 mốc đồng bộ gần nhất (nếu có)
  unavailableDependencies: string[];   // VD: ['billing-service'], ['catalog-room-projection']
  reason?: string;                     // Mã ngắn đã redact (không chứa stack trace/PII)
}
