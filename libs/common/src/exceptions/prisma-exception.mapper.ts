import { HttpStatus } from '@nestjs/common';
import { FailureClass, OperationOutcome, ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

export interface MappedPrismaError {
  status: number;
  errorCode: ServiceHubErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  failureClass: FailureClass;
  outcome?: OperationOutcome;
}

export interface PrismaErrorContext {
  operation?: 'DELETE' | 'CREATE' | 'UPDATE' | 'READ' | string;
}

function detectOperationFromError(error: any, ctx?: PrismaErrorContext): string {
  if (ctx?.operation) {
    return ctx.operation.toUpperCase();
  }
  const msg = String(error?.message || '').toLowerCase();
  if (msg.includes('.delete(') || msg.includes('.deletemany(')) {
    return 'DELETE';
  }
  if (msg.includes('.create(') || msg.includes('.createmany(')) {
    return 'CREATE';
  }
  if (msg.includes('.update(') || msg.includes('.updatemany(') || msg.includes('.upsert(')) {
    return 'UPDATE';
  }
  return 'UNKNOWN';
}

export function mapPrismaException(
  error: any,
  ctx?: PrismaErrorContext,
): MappedPrismaError | null {
  if (!error) return null;

  const name = String(error?.name || '');
  const code = typeof error?.code === 'string' ? error.code : '';
  const msg = String(error?.message || '');
  const lower = msg.toLowerCase();

  // PrismaClientValidationError is a server/query bug -> 500 (never 400 client fault)
  if (name === 'PrismaClientValidationError') {
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      errorCode: ServiceHubErrorCode.INTERNAL_ERROR,
      message: 'Hệ thống đang gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại sau.',
      retryable: false,
      failureClass: 'PERMANENT',
    };
  }

  // Connectivity / Pool exhaustion -> 503 DATABASE_UNAVAILABLE
  if (
    code === 'P1001' ||
    code === 'P1002' ||
    code === 'P1008' ||
    code === 'P1017' ||
    code === 'P2024' ||
    name === 'PrismaClientInitializationError' ||
    lower.includes('econnrefused') ||
    lower.includes('timed out fetching a new connection from the connection pool')
  ) {
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      errorCode: ServiceHubErrorCode.DATABASE_UNAVAILABLE,
      message: 'Cơ sở dữ liệu tạm thời gián đoạn. Vui lòng thử lại sau.',
      retryable: true,
      retryAfterMs: 2000,
      failureClass: 'TRANSIENT',
    };
  }

  // P2003 Foreign key constraint: context-sensitive DELETE (409) vs CREATE/UPDATE (400)
  if (code === 'P2003' || lower.includes('foreign key constraint') || lower.includes('23503')) {
    const op = detectOperationFromError(error, ctx);
    if (op === 'DELETE') {
      return {
        status: HttpStatus.CONFLICT,
        errorCode: ServiceHubErrorCode.RESOURCE_IN_USE,
        message: 'Dữ liệu đang được liên kết hoặc sử dụng ở mục khác, không thể xóa.',
        retryable: false,
        failureClass: 'PERMANENT',
      };
    }
    return {
      status: HttpStatus.BAD_REQUEST,
      errorCode: ServiceHubErrorCode.INVALID_REFERENCE,
      message: 'Tham chiếu dữ liệu liên kết không hợp lệ hoặc không tồn tại.',
      retryable: false,
      failureClass: 'PERMANENT',
    };
  }

  // Unique constraint -> 409 CONFLICT
  if (code === 'P2002' || lower.includes('unique constraint') || lower.includes('23505')) {
    return {
      status: HttpStatus.CONFLICT,
      errorCode: ServiceHubErrorCode.CONFLICT,
      message: 'Dữ liệu này đã tồn tại trong hệ thống. Vui lòng kiểm tra lại.',
      retryable: false,
      failureClass: 'PERMANENT',
    };
  }

  // Record not found -> 404 NOT_FOUND
  if (code === 'P2025' || lower.includes('record to update not found') || lower.includes('record to delete does not exist')) {
    return {
      status: HttpStatus.NOT_FOUND,
      errorCode: ServiceHubErrorCode.NOT_FOUND,
      message: 'Không tìm thấy dữ liệu cần thao tác hoặc dữ liệu đã bị xóa.',
      retryable: false,
      failureClass: 'PERMANENT',
    };
  }

  // Numeric overflow / Value too long -> 400 VALIDATION_FAILED
  if (
    code === 'P2020' ||
    code === 'P2000' ||
    lower.includes('unable to fit integer') ||
    lower.includes('numeric field overflow') ||
    lower.includes('value too long') ||
    lower.includes('22003') ||
    lower.includes('22001')
  ) {
    return {
      status: HttpStatus.BAD_REQUEST,
      errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
      message: 'Dữ liệu đầu vào vượt quá giới hạn cho phép của hệ thống.',
      retryable: false,
      failureClass: 'PERMANENT',
    };
  }

  if (name === 'PrismaClientKnownRequestError' || name === 'PrismaClientUnknownRequestError' || lower.includes('prismaclient')) {
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      errorCode: ServiceHubErrorCode.INTERNAL_ERROR,
      message: 'Hệ thống đang gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại sau.',
      retryable: false,
      failureClass: 'UNKNOWN',
    };
  }

  return null;
}
