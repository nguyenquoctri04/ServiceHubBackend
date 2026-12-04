import { Logger } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Duplex } from 'node:stream';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * Resolves the internal HTTP(S) target URL for Notification Service WebSocket/Socket.IO traffic.
 * Accepts http(s):// or ws(s):// URLs from NOTIFICATION_WS_URL and defaults to local port 3009.
 */
export function resolveNotificationWsTarget(
  rawUrl = process.env.NOTIFICATION_WS_URL,
  fallbackPort = process.env.PORT_NOTIFICATION_SERVICE || '3009',
): URL {
  const candidate = (rawUrl || `http://127.0.0.1:${fallbackPort}`).trim();
  const normalized = candidate
    .replace(/^ws:\/\//i, 'http://')
    .replace(/^wss:\/\//i, 'https://');

  const parsed = new URL(normalized);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported NOTIFICATION_WS_URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

/**
 * Extracts the URL pathname without query parameters so tokens in query strings are never logged.
 */
export function extractPathname(rawUrl?: string): string {
  if (!rawUrl) return '/';
  const qIdx = rawUrl.indexOf('?');
  return qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
}

/**
 * Strict allowlist for Socket.IO paths so the gateway cannot be abused as an open upgrade proxy.
 */
export function isSocketIoPath(rawUrl?: string): boolean {
  const pathname = extractPathname(rawUrl);
  return pathname === '/socket.io' || pathname.startsWith('/socket.io/');
}

function buildUpstreamHeaders(
  incomingHeaders: http.IncomingHttpHeaders,
  targetHost: string,
  remoteAddress?: string,
  isHttpsTarget?: boolean,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...incomingHeaders, host: targetHost };
  if (remoteAddress && !headers['x-forwarded-for']) {
    headers['x-forwarded-for'] = remoteAddress;
  }
  if (!headers['x-forwarded-proto']) {
    headers['x-forwarded-proto'] = isHttpsTarget ? 'https' : 'http';
  }
  return headers;
}

function serializeRawResponseHead(
  statusCode: number,
  statusMessage: string,
  rawHeaders: string[],
): string {
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage}`];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (name && value !== undefined) {
      lines.push(`${name}: ${value}`);
    }
  }
  lines.push('', '');
  return lines.join('\r\n');
}

function linkBidirectionalSockets(clientSocket: Duplex, upstreamSocket: Duplex): void {
  const cleanup = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };

  clientSocket.on('error', cleanup);
  upstreamSocket.on('error', cleanup);
  clientSocket.on('close', () => {
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  });
  upstreamSocket.on('close', () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
  });

  upstreamSocket.pipe(clientSocket);
  clientSocket.pipe(upstreamSocket);
}

export class NotificationWsProxy {
  private readonly logger = new Logger(NotificationWsProxy.name);
  private readonly target: URL;
  private readonly transport: typeof http | typeof https;
  private readonly targetPort: number;

  constructor(targetUrl?: URL) {
    this.target = targetUrl ?? resolveNotificationWsTarget();
    this.transport = this.target.protocol === 'https:' ? https : http;
    this.targetPort = this.target.port
      ? Number(this.target.port)
      : this.target.protocol === 'https:'
        ? 443
        : 80;
  }

  getTargetOrigin(): string {
    return this.target.origin;
  }

  /**
   * Proxies WebSocket upgrade requests for /socket.io/* to the internal notification-service.
   */
  handleUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const rawUrl = req.url || '/';
    if (!isSocketIoPath(rawUrl)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const pathname = extractPathname(rawUrl);
    const upstreamReq = this.transport.request({
      hostname: this.target.hostname,
      port: this.targetPort,
      method: req.method || 'GET',
      path: rawUrl,
      headers: buildUpstreamHeaders(
        req.headers,
        this.target.host,
        req.socket?.remoteAddress,
        this.target.protocol === 'https:',
      ),
    });

    upstreamReq.setTimeout(DEFAULT_HANDSHAKE_TIMEOUT_MS, () => {
      upstreamReq.destroy(new Error('WebSocket handshake timeout'));
    });

    upstreamReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      upstreamReq.setTimeout(0);
      socket.write(
        serializeRawResponseHead(
          proxyRes.statusCode ?? 101,
          proxyRes.statusMessage || 'Switching Protocols',
          proxyRes.rawHeaders,
        ),
      );
      if (proxyHead && proxyHead.length > 0) {
        socket.write(proxyHead);
      }
      linkBidirectionalSockets(socket, proxySocket);
    });

    upstreamReq.on('response', (proxyRes) => {
      upstreamReq.setTimeout(0);
      socket.write(
        serializeRawResponseHead(
          proxyRes.statusCode ?? 502,
          proxyRes.statusMessage || 'Bad Gateway',
          proxyRes.rawHeaders,
        ),
      );
      proxyRes.pipe(socket);
    });

    upstreamReq.on('error', (err) => {
      this.logger.warn(`WS upgrade proxy error on ${pathname}: ${err.message}`);
      if (socket.writable && !socket.destroyed) {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      if (!socket.destroyed) socket.destroy();
    });

    socket.on('error', () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    });

    if (head && head.length > 0) {
      upstreamReq.write(head);
    }
    upstreamReq.end();
  };

  /**
   * Proxies HTTP Socket.IO polling requests under /socket.io/* before body parsers consume the stream.
   */
  createHttpMiddleware() {
    return (req: Request, res: Response, next: NextFunction): void => {
      const rawUrl = req.originalUrl || req.url || '/';
      if (!isSocketIoPath(rawUrl)) {
        next();
        return;
      }

      const pathname = extractPathname(rawUrl);
      const upstreamReq = this.transport.request(
        {
          hostname: this.target.hostname,
          port: this.targetPort,
          method: req.method,
          path: rawUrl,
          headers: buildUpstreamHeaders(
            req.headers,
            this.target.host,
            req.ip || req.socket?.remoteAddress,
            this.target.protocol === 'https:',
          ),
        },
        (proxyRes) => {
          const responseHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
          if (res.hasHeader('access-control-allow-origin')) {
            delete responseHeaders['access-control-allow-origin'];
            delete responseHeaders['access-control-allow-credentials'];
            delete responseHeaders['vary'];
          }
          res.writeHead(proxyRes.statusCode ?? 502, responseHeaders);
          proxyRes.pipe(res);
        },
      );

      upstreamReq.setTimeout(DEFAULT_HANDSHAKE_TIMEOUT_MS, () => {
        upstreamReq.destroy(new Error('Socket.IO HTTP proxy timeout'));
      });

      upstreamReq.on('error', (err) => {
        this.logger.warn(`Socket.IO HTTP proxy error on ${pathname}: ${err.message}`);
        if (!res.headersSent) {
          res.status(502).json({ success: false, status: 502, data: null, message: 'Notification socket unavailable' });
        } else if (!res.writableEnded) {
          res.end();
        }
      });

      req.on('aborted', () => {
        if (!upstreamReq.destroyed) upstreamReq.destroy();
      });

      req.pipe(upstreamReq);
    };
  }
}
