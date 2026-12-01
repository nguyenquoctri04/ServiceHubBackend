import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { Transport, MicroserviceOptions } from '@nestjs/microservices';
import { ValidationPipe } from '@nestjs/common';
import { GlobalExceptionFilter, ResponseInterceptor, getRabbitMqOptions, SERVICE_QUEUES, HmacGuard } from '@app/common';
import { NotificationServiceModule } from './notification-service.module';

async function bootstrap() {
  const app = await NestFactory.create(NotificationServiceModule);

  app.enableCors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true,
  });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  const hmacGuard = app.get(HmacGuard);
  app.useGlobalGuards(hmacGuard);

  // Đăng ký global guard trước khi Nest tạo các message handler cho microservice.
  // Hybrid app cần inheritAppConfig để RabbitMQ handlers dùng cùng cấu hình global.
  const notificationMicroservice = app.connectMicroservice<MicroserviceOptions>(
    getRabbitMqOptions(SERVICE_QUEUES.NOTIFICATION),
    { inheritAppConfig: true },
  );

  await app.startAllMicroservices();
  await app.listen(process.env.PORT_NOTIFICATION_SERVICE || 3009);

  console.log('✅ Notification Service is running with RabbitMQ and WebSocket');
  console.log(`Notification WebSocket namespace: ${await app.getUrl()}/notifications`);
}
bootstrap();
