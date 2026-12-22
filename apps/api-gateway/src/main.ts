import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { HttpExceptionFilter, ResponseInterceptor, HTTP_HEADERS } from '@app/common';
import { TraceIdInterceptor } from '@app/common/observability/trace-id.interceptor';
import { initServiceHubOtelSdk, shutdownServiceHubOtelSdk } from '@app/common/observability/otel-context.util';
import * as express from 'express';
// import { createProxyMiddleware } from 'http-proxy-middleware';
import { NotificationWsProxy } from './proxy/notification-ws.proxy';
import cookieParser from 'cookie-parser';

async function bootstrap() {
  await initServiceHubOtelSdk('api-gateway');
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const wsProxy = new NotificationWsProxy();

  // Trust reverse-proxy headers so ThrottlerGuard sees real client IP
  app.set('trust proxy', 1);

  app.enableCors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      HTTP_HEADERS.IDEMPOTENCY_KEY,
      HTTP_HEADERS.LEGACY_IDEMPOTENCY_KEY,
      HTTP_HEADERS.TRACEPARENT,
      HTTP_HEADERS.TRACESTATE,
      'x-trace-id',
    ],
    exposedHeaders: [
      HTTP_HEADERS.TRACE_ID_RESPONSE,
      HTTP_HEADERS.DEGRADED_RESPONSE,
      HTTP_HEADERS.RETRY_AFTER,
      HTTP_HEADERS.LOCATION,
      'X-ServiceHub-Degraded-Dependencies',
    ],
  });

  // Forward Socket.IO polling before express.json/urlencoded consume the request stream
  app.use('/socket.io', wsProxy.createHttpMiddleware());

  app.use(cookieParser());

  // Limit global JSON/URL-encoded body size to prevent heap DoS (file uploads use multipart/form-data)
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ limit: '5mb', extended: true }));

  // Security headers — connectSrc cho phép WebSocket tới cùng origin
  const helmet = require('helmet');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          connectSrc: ["'self'", 'ws:', 'wss:'],
        },
      },
    }),
  );

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor(), new TraceIdInterceptor());
  app.enableShutdownHooks();
  process.once('SIGTERM', () => void shutdownServiceHubOtelSdk());
  process.once('SIGINT', () => void shutdownServiceHubOtelSdk());

  const httpServer = app.getHttpServer();
  httpServer.on('upgrade', wsProxy.handleUpgrade);

  // ─── WebSocket proxy ──────────────────────────────────────────────────────
  // Browser kết nối ws://localhost:3000/socket.io/ → gateway forward sang
  // notification-service trong Docker network.
  // Khi chạy local (không Docker): NOTIFICATION_SERVICE_URL=http://localhost:3009
  // const notificationServiceUrl =
  //   process.env.NOTIFICATION_SERVICE_URL || 'http://notification-service:3009';

  // const wsProxy = createProxyMiddleware({
  //   target: notificationServiceUrl,
  //   changeOrigin: true,
  //   ws: true,
  //   on: {
  //     error: (err: Error, _req: any, _res: any) => {
  //       console.error('[WS Proxy] Error:', err.message);
  //     },
  //   },
  // });

  // // Forward HTTP polling requests (Socket.IO fallback)
  // app.use('/socket.io', wsProxy);

  // // Forward WebSocket upgrade requests at HTTP server level
  // const server = app.getHttpServer();
  // server.on('upgrade', (req: any, socket: any, head: any) => {
  //   if (req.url?.startsWith('/socket.io')) {
  //     (wsProxy as any).upgrade(req, socket, head);
  //   }
  // });
  // ─────────────────────────────────────────────────────────────────────────

  await app.listen(process.env.PORT_API_GATEWAY || 3000);
  console.log(`✅ API Gateway is running on: ${await app.getUrl()} (Ready, WS proxy -> ${wsProxy.getTargetOrigin()})`);
}

bootstrap();
