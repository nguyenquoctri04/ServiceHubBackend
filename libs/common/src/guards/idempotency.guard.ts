import { BadRequestException, CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Observable } from 'rxjs';
import { HTTP_HEADERS } from '../contracts/amqp-headers.constants';
import { ServiceHubErrorCode } from '../contracts/error-taxonomy.types';

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
// Printable ASCII excluding control chars
const PRINTABLE_ASCII_REGEX = /^[\x21-\x7E]+$/;

/**
 * D-16: RFC 9651 Structured Field String parser (`"..."` with `\\` and `\"` unescaping)
 * isolated in the Gateway HTTP adapter so domain services only receive the decoded opaque string.
 */
export function parseRfc9651StringHeader(rawHeader: string): string {
  if (typeof rawHeader !== 'string' || rawHeader.length < 2) {
    throw new BadRequestException({
      statusCode: 400,
      errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
      message: 'Idempotency-Key must be an RFC 9651 Structured Field String (e.g. "<uuid>")',
    });
  }

  // RFC 9651 allows optional OWS around item, but do NOT trim inside quotes!
  const outer = rawHeader.trim();
  if (!outer.startsWith('"') || !outer.endsWith('"')) {
    throw new BadRequestException({
      statusCode: 400,
      errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
      message: 'Idempotency-Key must be enclosed in double quotes per RFC 9651',
    });
  }

  const inner = outer.slice(1, -1);
  let decoded = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\') {
      if (i + 1 >= inner.length) {
        throw new BadRequestException({
          statusCode: 400,
          errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
          message: 'Invalid escape sequence in Idempotency-Key',
        });
      }
      const next = inner[++i];
      if (next !== '"' && next !== '\\') {
        throw new BadRequestException({
          statusCode: 400,
          errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
          message: 'Invalid escape character in Idempotency-Key',
        });
      }
      decoded += next;
    } else if (ch === '"' || ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) > 0x7e) {
      throw new BadRequestException({
        statusCode: 400,
        errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
        message: 'Invalid character in Idempotency-Key',
      });
    } else {
      decoded += ch;
    }
  }

  if (decoded.length === 0 || decoded.length > MAX_IDEMPOTENCY_KEY_LENGTH || !PRINTABLE_ASCII_REGEX.test(decoded)) {
    throw new BadRequestException({
      statusCode: 400,
      errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
      message: 'Idempotency-Key must be 1..255 printable ASCII characters',
    });
  }

  return decoded;
}

/**
 * Gateway HTTP Adapter (D-16):
 * - Prefers standard `Idempotency-Key` (RFC 9651 Structured Field String; also tolerates unquoted UUID only if explicit legacy flag, strictly RFC 9651 by default).
 * - Accepts temporary `X-Idempotency-Key` legacy raw string alias.
 * - If BOTH are present and differ after parsing -> throws 400 IDEMPOTENCY_HEADER_CONFLICT.
 */
export function resolveIdempotencyKeyFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const stdRaw = headers[HTTP_HEADERS.IDEMPOTENCY_KEY];
  const legacyRaw = headers[HTTP_HEADERS.LEGACY_IDEMPOTENCY_KEY];

  if (Array.isArray(stdRaw) || Array.isArray(legacyRaw)) {
    throw new BadRequestException({
      statusCode: 400,
      errorCode: ServiceHubErrorCode.IDEMPOTENCY_HEADER_CONFLICT,
      message: 'Multiple Idempotency-Key headers are not allowed',
    });
  }

  const parsedStd = stdRaw !== undefined ? parseRfc9651StringHeader(stdRaw) : undefined;
  let parsedLegacy: string | undefined;
  if (legacyRaw !== undefined) {
    if (
      typeof legacyRaw !== 'string' ||
      legacyRaw.length === 0 ||
      legacyRaw.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
      !PRINTABLE_ASCII_REGEX.test(legacyRaw)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
        message: 'Invalid X-Idempotency-Key header',
      });
    }
    parsedLegacy = legacyRaw;
  }

  if (parsedStd !== undefined && parsedLegacy !== undefined && parsedStd !== parsedLegacy) {
    throw new BadRequestException({
      statusCode: 400,
      errorCode: ServiceHubErrorCode.IDEMPOTENCY_HEADER_CONFLICT,
      message: 'Idempotency-Key and X-Idempotency-Key headers conflict',
    });
  }

  return parsedStd ?? parsedLegacy;
}

@Injectable()
export class IdempotencyGuard implements CanActivate {
  canActivate(
    context: ExecutionContext,
  ): boolean | Promise<boolean> | Observable<boolean> {
    const request = context.switchToHttp().getRequest();
    const resolved = resolveIdempotencyKeyFromHeaders(request?.headers || {});

    if (!resolved) {
      throw new BadRequestException({
        statusCode: 400,
        errorCode: ServiceHubErrorCode.VALIDATION_FAILED,
        message: 'Missing Idempotency-Key header',
      });
    }

    request.idempotencyKey = resolved;
    return true;
  }
}
