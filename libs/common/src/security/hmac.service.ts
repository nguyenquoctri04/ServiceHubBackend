import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import {
  canonicalJson,
  DurableCommandEnvelope,
  DurableEventEnvelope,
  IHmacDurableKeyResolver,
} from '../contracts/envelope.types';
import { SecureRpcRequest } from './hmac.type';

@Injectable()
export class HmacService implements IHmacDurableKeyResolver {
  private readonly timestampTolerance = 30_000;

  constructor(@Optional() private readonly configService?: ConfigService) {}

  // =========================================================================
  // Profile A — Synchronous RPC (freshness ±30s + requestId nonce, sigVersion 1|2)
  // =========================================================================

  createRequest<T>(
    service: string,
    secret: string,
    data: T,
    pattern: string,
    options?: {
      sigVersion?: 1 | 2;
      keyId?: string;
      deadlineEpochMs?: number;
      idempotencyKey?: string;
      traceparent?: string;
      tracestate?: string;
      requestId?: string;
    },
  ): SecureRpcRequest<T> {
    const timestamp = Date.now();
    const requestId = options?.requestId || randomUUID();
    const sigVersion: 1 | 2 = options?.sigVersion ?? 2;

    const signature =
      sigVersion === 2
        ? this.createSignatureV2(
            secret,
            service,
            timestamp,
            requestId,
            pattern,
            options?.deadlineEpochMs,
            options?.idempotencyKey,
            data,
          )
        : this.createSignatureV1(secret, service, timestamp, requestId, pattern, data);

    return {
      meta: {
        sigVersion,
        service,
        ...(options?.keyId ? { keyId: options.keyId } : {}),
        timestamp,
        requestId,
        pattern,
        ...(options?.deadlineEpochMs !== undefined ? { deadlineEpochMs: options.deadlineEpochMs } : {}),
        ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options?.traceparent ? { traceparent: options.traceparent } : {}),
        ...(options?.tracestate ? { tracestate: options.tracestate } : {}),
        signature,
      },
      data,
    };
  }

  verifyRequest<T>(request: SecureRpcRequest<T>, secret: string): boolean {
    const {
      sigVersion,
      service,
      timestamp,
      requestId,
      pattern,
      deadlineEpochMs,
      idempotencyKey,
      signature,
    } = request?.meta || ({} as any);

    if (!service || !timestamp || !requestId || !pattern || !signature) {
      return false;
    }

    const now = Date.now();
    if (Math.abs(now - timestamp) > this.timestampTolerance) {
      return false;
    }

    const version = sigVersion ?? 1;
    const expectedSignature =
      version === 2
        ? this.createSignatureV2(
            secret,
            service,
            timestamp,
            requestId,
            pattern,
            deadlineEpochMs,
            idempotencyKey,
            request.data,
          )
        : this.createSignatureV1(secret, service, timestamp, requestId, pattern, request.data);

    return this.safeCompare(signature, expectedSignature);
  }

  private createSignatureV1<T>(
    secret: string,
    service: string,
    timestamp: number,
    requestId: string,
    pattern: string,
    data: T,
  ): string {
    const payload = [
      service,
      timestamp,
      requestId,
      pattern,
      JSON.stringify(data),
    ].join('.');

    return createHmac('sha256', secret).update(payload).digest('hex');
  }

  private createSignatureV2<T>(
    secret: string,
    service: string,
    timestamp: number,
    requestId: string,
    pattern: string,
    deadlineEpochMs: number | undefined,
    idempotencyKey: string | undefined,
    data: T,
  ): string {
    const payload = [
      'v2',
      service,
      String(timestamp),
      requestId,
      pattern,
      deadlineEpochMs !== undefined ? String(deadlineEpochMs) : '',
      idempotencyKey ?? '',
      canonicalJson(data),
    ].join('.');

    return createHmac('sha256', secret).update(payload).digest('hex');
  }

  // =========================================================================
  // Profile B — Durable Event & Command Signing (No ±30s timestamp limit)
  // =========================================================================

  getSigningKey(source: string): { keyId: string; secret: string } {
    const serviceToken = this.normalizeSourceEnvToken(source);
    const keyId =
      this.getEnv(`HMAC_SIGNING_KEY_ID_${serviceToken}`) ||
      this.getEnv('OUTBOX_HMAC_KEY_ID') ||
      'hmac-k1-default';

    const perSourceSecret =
      this.getEnv(`HMAC_KEY_${serviceToken}_${this.normalizeKeyIdEnvToken(keyId)}`) ||
      this.getEnv(`HMAC_SECRET_${serviceToken}`) ||
      this.getEnv(`${serviceToken}_SECRET`);

    if (!perSourceSecret || perSourceSecret.trim().length === 0) {
      throw new Error(`Missing durable HMAC signing secret for source="${source}"`);
    }

    return { keyId, secret: perSourceSecret };
  }

  getVerificationKey(source: string, keyId: string): string | null {
    return this.getVerificationKeys(source, keyId)[0] || null;
  }

  private getVerificationKeys(source: string, keyId: string): string[] {
    const serviceToken = this.normalizeSourceEnvToken(source);
    const keyToken = this.normalizeKeyIdEnvToken(keyId || 'default');
    const candidates = [
      this.getEnv(`HMAC_KEY_${serviceToken}_${keyToken}`),
      this.getEnv(`HMAC_PREVIOUS_KEY_${serviceToken}`),
      this.getEnv(`HMAC_SECRET_${serviceToken}`),
      this.getEnv(`${serviceToken}_SECRET`),
    ];
    if (!this.isLegacyEventCompatibilityRemoved()) {
      candidates.push(
        this.getEnv('OUTBOX_HMAC_SECRET'),
        this.getEnv('OUTBOX_HMAC_PREVIOUS_SECRET'),
        this.getEnv('HMAC_SECRET'),
        this.getEnv('API_GATEWAY_SECRET'),
      );
    }
    return [...new Set(candidates.filter((value): value is string => Boolean(value?.trim())))];
  }

  computeDurableEventSignature(
    envelope: Omit<DurableEventEnvelope, 'eventsignature'> & { eventsignature?: string },
    secret: string,
  ): string {
    const payloadHash = createHash('sha256')
      .update(canonicalJson(envelope.data ?? {}))
      .digest('hex');

    const raw = [
      'evt:v2',
      envelope.id,
      envelope.source,
      envelope.type,
      envelope.subject ?? '',
      envelope.time,
      envelope.correlationid,
      envelope.causationid ?? '',
      envelope.aggregatetype,
      envelope.aggregateid,
      String(envelope.aggregaterevision),
      envelope.streamname ?? '',
      envelope.streamsequence ?? '',
      envelope.orderingkey,
      envelope.keyid,
      envelope.expiresat ?? '',
      payloadHash,
    ].join('|');

    return createHmac('sha256', secret).update(raw).digest('hex');
  }

  verifyDurableEventSignature(
    envelope: DurableEventEnvelope,
    secretOverride?: string,
  ): boolean {
    if (!envelope?.eventsignature || typeof envelope.eventsignature !== 'string') {
      return false;
    }
    const secrets = secretOverride
      ? [secretOverride]
      : this.getVerificationKeys(envelope.source, envelope.keyid);
    return secrets.some((secret) => this.safeCompare(
      envelope.eventsignature,
      this.computeDurableEventSignature(envelope, secret),
    ));
  }

  computeDurableCommandSignature(
    envelope: Omit<DurableCommandEnvelope, 'signature'> & { signature?: string },
    secret: string,
  ): string {
    const payloadHash = createHash('sha256')
      .update(canonicalJson(envelope.payload ?? {}))
      .digest('hex');

    const raw = [
      'cmd:v2',
      envelope.commandId,
      envelope.commandType,
      envelope.source,
      envelope.targetService,
      envelope.idempotencyKey,
      envelope.correlationId,
      envelope.aggregateType,
      envelope.aggregateId,
      envelope.orderingKey,
      envelope.streamName ?? '',
      envelope.streamSequence ?? '',
      envelope.issuedAt,
      envelope.causationId ?? '',
      envelope.sagaId ?? '',
      envelope.requestJobId ?? '',
      envelope.replyCorrelationId ?? '',
      envelope.expiresAt ?? '',
      envelope.keyId,
      payloadHash,
    ].join('|');

    return createHmac('sha256', secret).update(raw).digest('hex');
  }

  verifyDurableCommandSignature(
    envelope: DurableCommandEnvelope,
    secretOverride?: string,
  ): boolean {
    if (!envelope?.signature || typeof envelope.signature !== 'string') {
      return false;
    }
    const secrets = secretOverride
      ? [secretOverride]
      : this.getVerificationKeys(envelope.source, envelope.keyId);
    return secrets.some((secret) => this.safeCompare(
      envelope.signature,
      this.computeDurableCommandSignature(envelope, secret),
    ));
  }

  private getEnv(key: string): string | undefined {
    return this.configService?.get<string>(key) || process.env[key];
  }

  private isLegacyEventCompatibilityRemoved(): boolean {
    return this.getEnv('EVENT_AUDIT_SOURCE_COMPAT_REMOVED') === 'true' ||
      this.getEnv('EVENT_AUDIT_LEGACY_COMPAT_REMOVED') === 'true';
  }

  private normalizeSourceEnvToken(source: string): string {
    return String(source || '')
      .replace(/^urn:servicehub:/i, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .toUpperCase();
  }

  private normalizeKeyIdEnvToken(keyId: string): string {
    return String(keyId || '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .toUpperCase();
  }

  private safeCompare(a: string, b: string): boolean {
    const aBuffer = Buffer.from(a);
    const bBuffer = Buffer.from(b);

    if (aBuffer.length !== bBuffer.length) {
      return false;
    }

    return timingSafeEqual(aBuffer, bBuffer);
  }
}
