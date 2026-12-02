import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { GlobalExceptionFilter, ResponseInterceptor } from '@app/common';
import { TraceIdInterceptor } from '@app/common/observability/trace-id.interceptor';
import * as cookieParser from 'cookie-parser';
import * as express from 'express';
import { NotificationWsProxy } from './proxy/notification-ws.proxy';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const wsProxy = new NotificationWsProxy();

  // Trust reverse-proxy headers so ThrottlerGuard sees real client IP
  app.set('trust proxy', 1);

  app.enableCors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true,
  });

  // Forward Socket.IO polling before express.json/urlencoded consume the request stream
  app.use('/socket.io', wsProxy.createHttpMiddleware());

  app.use(cookieParser());

  // Limit global JSON/URL-encoded body size to prevent heap DoS (file uploads use multipart/form-data)
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ limit: '5mb', extended: true }));

  // Security headers
  const helmet = require('helmet');
  app.use(helmet());

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor(), new TraceIdInterceptor());
  app.enableShutdownHooks();

  const httpServer = app.getHttpServer();
  httpServer.on('upgrade', wsProxy.handleUpgrade);

  await app.listen(process.env.PORT_API_GATEWAY || 3000);
  console.log(`✅ API Gateway is running on: ${await app.getUrl()} (Ready, WS proxy -> ${wsProxy.getTargetOrigin()})`);
}

bootstrap();
