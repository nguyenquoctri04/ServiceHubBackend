import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import { Duplex, PassThrough } from 'node:stream';
import {
  NotificationWsProxy,
  extractPathname,
  isSocketIoPath,
  resolveNotificationWsTarget,
} from './notification-ws.proxy';

class MockEndpointSocket extends Duplex {
  override destroyed = false;
  remoteAddress = '127.0.0.1';
  readonly written: string[] = [];

  override _read(): void {}

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.written.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    callback();
  }

  override destroy(error?: Error): this {
    this.destroyed = true;
    return super.destroy(error);
  }
}

describe('NotificationWsProxy', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('normalizes ws:// and wss:// URLs and defaults to local 3009', () => {
    expect(resolveNotificationWsTarget('http://notification-service:3009').origin).toBe(
      'http://notification-service:3009',
    );
    expect(resolveNotificationWsTarget('ws://notification-service:3009').origin).toBe(
      'http://notification-service:3009',
    );
    expect(resolveNotificationWsTarget('wss://notif.internal:3443').origin).toBe(
      'https://notif.internal:3443',
    );
    expect(resolveNotificationWsTarget(undefined, '3009').origin).toBe('http://127.0.0.1:3009');
  });

  it('allows only /socket.io paths and strips query strings for safe logging', () => {
    expect(isSocketIoPath('/socket.io/?EIO=4&transport=websocket&token=secret')).toBe(true);
    expect(isSocketIoPath('/socket.io')).toBe(true);
    expect(isSocketIoPath('/api/auth/login')).toBe(false);
    expect(isSocketIoPath('/socket.io-admin')).toBe(false);
    expect(extractPathname('/socket.io/?token=secret-jwt')).toBe('/socket.io/');
  });

  it('forwards WebSocket upgrade handshake and bidirectional frames on /socket.io', async () => {
    const proxy = new NotificationWsProxy(new URL('http://notification-service:3009'));
    const upstreamReq = new EventEmitter() as any;
    upstreamReq.destroyed = false;
    upstreamReq.setTimeout = jest.fn();
    upstreamReq.write = jest.fn();
    upstreamReq.end = jest.fn();
    upstreamReq.destroy = jest.fn();

    let capturedOptions: http.RequestOptions | undefined;
    jest.spyOn(http, 'request').mockImplementation((options: any) => {
      capturedOptions = options;
      return upstreamReq;
    });

    const clientSocket = new MockEndpointSocket();
    const upstreamSocket = new MockEndpointSocket();

    proxy.handleUpgrade(
      {
        method: 'GET',
        url: '/socket.io/?EIO=4&transport=websocket&token=abc',
        headers: {
          host: 'localhost:3000',
          upgrade: 'websocket',
          connection: 'Upgrade',
        },
        socket: { remoteAddress: '10.0.0.5' } as any,
      } as http.IncomingMessage,
      clientSocket,
      Buffer.alloc(0),
    );

    expect(capturedOptions).toMatchObject({
      hostname: 'notification-service',
      port: 3009,
      path: '/socket.io/?EIO=4&transport=websocket&token=abc',
    });
    expect((capturedOptions?.headers as Record<string, string>)?.host).toBe(
      'notification-service:3009',
    );

    upstreamReq.emit(
      'upgrade',
      {
        statusCode: 101,
        statusMessage: 'Switching Protocols',
        rawHeaders: ['Upgrade', 'websocket', 'Connection', 'Upgrade'],
      },
      upstreamSocket,
      Buffer.from('head-frame'),
    );

    // Simulate incoming data arriving on each side of the tunnel
    upstreamSocket.push('from-upstream');
    clientSocket.push('from-client');
    await new Promise((r) => setImmediate(r));

    const writtenToClient = clientSocket.written.join('');
    expect(writtenToClient).toContain('HTTP/1.1 101 Switching Protocols');
    expect(writtenToClient).toContain('head-frame');
    expect(writtenToClient).toContain('from-upstream');
    expect(upstreamSocket.written.join('')).toBe('from-client');
  });

  it('rejects non-socket.io upgrade requests with 404 without calling upstream', () => {
    const requestSpy = jest.spyOn(http, 'request');
    const proxy = new NotificationWsProxy(new URL('http://notification-service:3009'));
    const clientSocket = new MockEndpointSocket();

    proxy.handleUpgrade(
      {
        method: 'GET',
        url: '/admin/internal',
        headers: {},
      } as http.IncomingMessage,
      clientSocket,
      Buffer.alloc(0),
    );

    expect(requestSpy).not.toHaveBeenCalled();
    expect(clientSocket.written.join('')).toContain('HTTP/1.1 404 Not Found');
    expect(clientSocket.destroyed).toBe(true);
  });

  it('returns 502 Bad Gateway when upstream upgrade errors', () => {
    const proxy = new NotificationWsProxy(new URL('http://notification-service:3009'));
    const upstreamReq = new EventEmitter() as any;
    upstreamReq.destroyed = false;
    upstreamReq.setTimeout = jest.fn();
    upstreamReq.write = jest.fn();
    upstreamReq.end = jest.fn();
    upstreamReq.destroy = jest.fn();

    jest.spyOn(http, 'request').mockReturnValue(upstreamReq);

    const clientSocket = new MockEndpointSocket();

    proxy.handleUpgrade(
      {
        method: 'GET',
        url: '/socket.io/?EIO=4&transport=websocket&token=secret-jwt',
        headers: {},
      } as http.IncomingMessage,
      clientSocket,
      Buffer.alloc(0),
    );

    upstreamReq.emit('error', new Error('connect ECONNREFUSED'));

    expect(clientSocket.written.join('')).toContain('HTTP/1.1 502 Bad Gateway');
    expect(clientSocket.destroyed).toBe(true);
  });

  it('forwards HTTP polling requests and deduplicates CORS headers when gateway already set them', async () => {
    const proxy = new NotificationWsProxy(new URL('http://notification-service:3009'));
    const middleware = proxy.createHttpMiddleware();

    const upstreamReq = new MockEndpointSocket() as any;
    upstreamReq.setTimeout = jest.fn();

    let capturedOptions: http.RequestOptions | undefined;
    jest.spyOn(http, 'request').mockImplementation((options: any, cb: any) => {
      capturedOptions = options;
      const upstreamRes = new PassThrough() as any;
      upstreamRes.statusCode = 200;
      upstreamRes.headers = {
        'content-type': 'text/plain; charset=UTF-8',
        'access-control-allow-origin': 'http://localhost:5173',
        vary: 'Origin',
      };
      process.nextTick(() => {
        cb(upstreamRes);
        upstreamRes.end('0{"sid":"abc"}');
      });
      return upstreamReq;
    });

    const req = new PassThrough() as any;
    req.method = 'GET';
    req.url = '/?EIO=4&transport=polling';
    req.originalUrl = '/socket.io/?EIO=4&transport=polling';
    req.headers = { host: 'localhost:3000' };
    req.ip = '127.0.0.1';

    const res = new PassThrough() as any;
    res.headersSent = false;
    res.hasHeader = jest.fn((name: string) => name.toLowerCase() === 'access-control-allow-origin');
    res.writeHead = jest.fn();
    const bodyChunks: string[] = [];
    res.on('data', (c: Buffer) => bodyChunks.push(c.toString('utf8')));

    await new Promise<void>((resolve) => {
      res.on('finish', resolve);
      middleware(req, res, jest.fn());
      req.end();
    });

    expect(capturedOptions?.path).toBe('/socket.io/?EIO=4&transport=polling');
    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'content-type': 'text/plain; charset=UTF-8',
    });
    expect(bodyChunks.join('')).toBe('0{"sid":"abc"}');
  });
});
