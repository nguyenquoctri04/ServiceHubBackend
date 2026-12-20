import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';
import {
  context as otelContext,
  propagation,
  trace,
  TextMapGetter,
  TextMapSetter,
} from '@opentelemetry/api';

export interface W3CTraceCarrier {
  traceparent?: string | null;
  tracestate?: string | null;
}

export interface ActiveTraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
  traceparent: string;
  tracestate?: string;
}

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const traceStorage = new AsyncLocalStorage<ActiveTraceContext>();

let otelSdkInstance: { start: () => void; shutdown: () => Promise<void> } | null = null;

const recordGetter: TextMapGetter<Record<string, unknown>> = {
  keys(carrier) {
    return Object.keys(carrier || {});
  },
  get(carrier, key) {
    if (!carrier) return undefined;
    const direct = carrier[key] ?? carrier[key.toLowerCase()];
    if (Array.isArray(direct)) return typeof direct[0] === 'string' ? direct[0] : undefined;
    return typeof direct === 'string' ? direct : undefined;
  },
};

const recordSetter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    if (carrier) {
      carrier[key] = value;
    }
  },
};

export function randomTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function randomSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function parseTraceparent(header?: string | null): {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
} | null {
  if (!header || typeof header !== 'string') {
    return null;
  }
  const match = TRACEPARENT_REGEX.exec(header.trim());
  if (!match) {
    return null;
  }
  const [, traceId, parentSpanId, traceFlags] = match;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) {
    return null;
  }
  return {
    traceId: traceId.toLowerCase(),
    parentSpanId: parentSpanId.toLowerCase(),
    traceFlags: traceFlags.toLowerCase(),
  };
}

export function buildTraceparent(
  traceId: string,
  spanId: string,
  traceFlags = '01',
): string {
  const normalizedTrace = /^[0-9a-f]{32}$/i.test(traceId) ? traceId.toLowerCase() : randomTraceId();
  const normalizedSpan = /^[0-9a-f]{16}$/i.test(spanId) ? spanId.toLowerCase() : randomSpanId();
  const normalizedFlags = /^[0-9a-f]{2}$/i.test(traceFlags) ? traceFlags.toLowerCase() : '01';
  return `00-${normalizedTrace}-${normalizedSpan}-${normalizedFlags}`;
}

export function createChildTraceContext(
  incoming?: { traceparent?: string | null; tracestate?: string | null; traceIdHint?: string | null },
): ActiveTraceContext {
  const parsed = parseTraceparent(incoming?.traceparent);
  const current = traceStorage.getStore();
  const traceId =
    parsed?.traceId ||
    current?.traceId ||
    (incoming?.traceIdHint && /^[0-9a-f]{32}$/i.test(incoming.traceIdHint)
      ? incoming.traceIdHint.toLowerCase()
      : randomTraceId());
  const traceFlags = parsed?.traceFlags || current?.traceFlags || '01';
  const spanId = randomSpanId();
  const tracestate =
    (typeof incoming?.tracestate === 'string' && incoming.tracestate.trim()) ||
    current?.tracestate ||
    undefined;

  return {
    traceId,
    spanId,
    traceFlags,
    traceparent: buildTraceparent(traceId, spanId, traceFlags),
    ...(tracestate ? { tracestate } : {}),
  };
}

export function getActiveTraceContext(): ActiveTraceContext {
  const stored = traceStorage.getStore();
  if (stored) {
    return stored;
  }
  const activeSpan = trace.getActiveSpan();
  const spanCtx = activeSpan?.spanContext();
  if (spanCtx && spanCtx.traceId && spanCtx.spanId) {
    return {
      traceId: spanCtx.traceId,
      spanId: spanCtx.spanId,
      traceFlags: (spanCtx.traceFlags & 1) === 1 ? '01' : '00',
      traceparent: buildTraceparent(spanCtx.traceId, spanCtx.spanId),
    };
  }
  const traceId = randomTraceId();
  const spanId = randomSpanId();
  return {
    traceId,
    spanId,
    traceFlags: '01',
    traceparent: buildTraceparent(traceId, spanId, '01'),
  };
}

/**
 * Runs a function inside a child W3C trace context (AsyncLocalStorage + OTel context bridge)
 * so RxJS subscriptions & async calls preserve traceId while minting a fresh spanId per hop.
 */
export function runWithTraceContext<T>(
  ctx: ActiveTraceContext,
  fn: () => T,
): T {
  const extracted = propagation.extract(otelContext.active(), {
    traceparent: ctx.traceparent,
    ...(ctx.tracestate ? { tracestate: ctx.tracestate } : {}),
  }, recordGetter);
  return otelContext.with(extracted, () => traceStorage.run(ctx, fn));
}

function toSingleString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}

export function extractTraceContext(carrier?: Record<string, unknown> | null): ActiveTraceContext {
  if (!carrier) {
    return createChildTraceContext();
  }
  const traceparent = toSingleString(recordGetter.get(carrier, 'traceparent'));
  const tracestate = toSingleString(recordGetter.get(carrier, 'tracestate'));
  const traceIdHint = toSingleString(recordGetter.get(carrier, 'x-trace-id'));
  return createChildTraceContext({ traceparent, tracestate, traceIdHint });
}

/**
 * Re-injects W3C traceparent with a fresh spanId for an outgoing RPC/AMQP hop.
 */
export function injectTraceContextForHop(carrier: Record<string, string> = {}): W3CTraceCarrier & Record<string, string> {
  const parent = getActiveTraceContext();
  const hopSpanId = randomSpanId();
  const hopTraceparent = buildTraceparent(parent.traceId, hopSpanId, parent.traceFlags);
  carrier.traceparent = hopTraceparent;
  if (parent.tracestate) {
    carrier.tracestate = parent.tracestate;
  }
  propagation.inject(otelContext.active(), carrier, recordSetter);
  // Ensure hopTraceparent uses fresh spanId if no active OTel SDK tracer overrode it
  if (!parseTraceparent(carrier.traceparent)) {
    carrier.traceparent = hopTraceparent;
  }
  return carrier;
}

/**
 * Initializes OpenTelemetry NodeSDK when OTEL_ENABLED=true.
 */
export async function initServiceHubOtelSdk(serviceName: string): Promise<void> {
  if (process.env.OTEL_ENABLED !== 'true' || otelSdkInstance) {
    return;
  }
  try {
    // Dynamic require keeps test startup lightweight unless OTEL_ENABLED=true
    const { NodeSDK } = require('@opentelemetry/sdk-node');
    const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
    const { AmqplibInstrumentation } = require('@opentelemetry/instrumentation-amqplib');

    otelSdkInstance = new NodeSDK({
      serviceName,
      instrumentations: [
        new HttpInstrumentation(),
        new AmqplibInstrumentation(),
      ],
    });
    otelSdkInstance?.start();
  } catch {
    // Non-fatal in local/test runtimes without full collector setup
  }
}

export async function shutdownServiceHubOtelSdk(): Promise<void> {
  if (otelSdkInstance) {
    await otelSdkInstance.shutdown().catch(() => undefined);
    otelSdkInstance = null;
  }
}
