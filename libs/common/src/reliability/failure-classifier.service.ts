import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { FailureClass, ServiceHubErrorCode } from '../contracts/error-taxonomy.types';
import { mapPrismaException } from '../exceptions/prisma-exception.mapper';

export class InboxPayloadMismatchError extends Error {
  public readonly failureClass: FailureClass = 'SECURITY';
  public readonly errorCode = ServiceHubErrorCode.INVALID_SIGNATURE;

  constructor(message = 'Inbox payload hash mismatch for existing messageId') {
    super(message);
    this.name = 'InboxPayloadMismatchError';
  }
}

@Injectable()
export class FailureClassifierService {
  classify(error: unknown): FailureClass {
    if (!error) {
      return 'UNKNOWN';
    }

    if (error instanceof InboxPayloadMismatchError) {
      return 'SECURITY';
    }

    const prismaMapped = mapPrismaException(error);
    if (prismaMapped) {
      return prismaMapped.failureClass;
    }

    const raw = error instanceof RpcException ? (error.getError() as any) : (error as any);

    if (raw?.failureClass && ['TRANSIENT', 'PERMANENT', 'SECURITY', 'UNKNOWN'].includes(raw.failureClass)) {
      return raw.failureClass as FailureClass;
    }

    const errorCode = String(raw?.errorCode || '').toUpperCase();
    if (
      errorCode === ServiceHubErrorCode.INVALID_SIGNATURE ||
      errorCode === ServiceHubErrorCode.UNAUTHORIZED_EVENT_SOURCE ||
      errorCode === ServiceHubErrorCode.REPLAY_DETECTED
    ) {
      return 'SECURITY';
    }

    if (
      errorCode === ServiceHubErrorCode.DATABASE_UNAVAILABLE ||
      errorCode === ServiceHubErrorCode.DEPENDENCY_UNAVAILABLE ||
      errorCode === ServiceHubErrorCode.REPLAY_STORE_UNAVAILABLE ||
      errorCode === ServiceHubErrorCode.DEADLINE_EXCEEDED ||
      errorCode === ServiceHubErrorCode.RATE_LIMIT_EXCEEDED
    ) {
      return 'TRANSIENT';
    }

    if (
      errorCode === ServiceHubErrorCode.VALIDATION_FAILED ||
      errorCode === ServiceHubErrorCode.NOT_FOUND ||
      errorCode === ServiceHubErrorCode.CONFLICT ||
      errorCode === ServiceHubErrorCode.FORBIDDEN ||
      errorCode === ServiceHubErrorCode.JOB_EXPIRED ||
      errorCode === ServiceHubErrorCode.IDEMPOTENCY_KEY_REUSED
    ) {
      return 'PERMANENT';
    }

    const statusCode = Number(raw?.statusCode ?? raw?.status ?? 0);
    if (statusCode === 401) return 'SECURITY';
    if (statusCode === 429 || statusCode === 503 || statusCode === 504) return 'TRANSIENT';
    if (statusCode >= 400 && statusCode < 500) return 'PERMANENT';

    const code = String(raw?.code || '').toUpperCase();
    const message = String(raw?.message || error).toLowerCase();
    if (
      ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE'].includes(code) ||
      message.includes('timeout') ||
      message.includes('connection closed') ||
      message.includes('channel closed')
    ) {
      return 'TRANSIENT';
    }

    return 'UNKNOWN';
  }
}
