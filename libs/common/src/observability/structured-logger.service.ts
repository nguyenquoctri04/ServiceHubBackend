import { Injectable, LoggerService } from '@nestjs/common';
import { getActiveTraceContext } from './otel-context.util';

const SENSITIVE_KEY_REGEX =
  /^(authorization|cookie|set-cookie|password|passphrase|secret|hmacsecret|signature|eventsignature|token|accesstoken|refreshtoken|apikey|privatekey|encryptedprivatekey|cccd|idnumber|documentnumber|numbercard|bankaccount|recipientaccountnumber|recipientbin|bin|email|phone)$/i;

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    if (value instanceof Date) {
      return value.toISOString();
    }
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.replace(/[_-]/g, '');
      if (SENSITIVE_KEY_REGEX.test(normalizedKey)) {
        output[key] = '[REDACTED]';
      } else {
        output[key] = redactSensitiveValue(val, depth + 1);
      }
    }
    return output;
  }
  return value;
}

export function redactString(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(cloudinary:\/\/)[^:@\s]+:[^@\s]+(@)/gi, '$1[REDACTED]$2')
    .replace(/(amqp[s]?:\/\/)[^:@\s]+:[^@\s]+(@)/gi, '$1[REDACTED]$2')
    .replace(/(postgres(?:ql)?:\/\/)[^:@\s]+:[^@\s]+(@)/gi, '$1[REDACTED]$2')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/\b(password|passphrase|secret|token|apikey|api_key)\s*([=:])\s*([^\s,;]+)/gi, '$1$2[REDACTED]')
    .replace(/\b\d{12}\b/g, '[REDACTED_CCCD]');
}

@Injectable()
export class StructuredLogger implements LoggerService {
  log(message: any, context?: string) {
    this.printLog('INFO', message, context);
  }

  error(message: any, trace?: string, context?: string) {
    this.printLog('ERROR', message, context, trace);
  }

  warn(message: any, context?: string) {
    this.printLog('WARN', message, context);
  }

  debug?(message: any, context?: string) {
    this.printLog('DEBUG', message, context);
  }

  verbose?(message: any, context?: string) {
    this.printLog('VERBOSE', message, context);
  }

  private printLog(level: string, message: any, context?: string, trace?: string) {
    const traceCtx = getActiveTraceContext();
    const redactedMsg =
      typeof message === 'string' ? redactString(message) : redactSensitiveValue(message);
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      context: context || 'Application',
      traceId: traceCtx.traceId,
      spanId: traceCtx.spanId,
      message: redactedMsg,
    };
    if (trace) {
      entry.trace = redactString(trace);
    }
    const serialized = JSON.stringify(entry);
    if (level === 'ERROR') {
      console.error(serialized);
    } else {
      console.log(serialized);
    }
  }
}
