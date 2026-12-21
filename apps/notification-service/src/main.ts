import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_PROJECTION_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { NotificationServiceModule } from './notification-service.module';

async function bootstrap() {
  const app = await bootstrapServiceHubMicroservice(NotificationServiceModule, {
    serviceName: 'notification-service',
    rpcQueue: SERVICE_RPC_QUEUES.NOTIFICATION,
    legacyQueue: SERVICE_QUEUES.NOTIFICATION,
    durableQueues: [
      SERVICE_COMMAND_QUEUES.NOTIFICATION,
      SERVICE_EVENT_QUEUES.NOTIFICATION,
      SERVICE_PROJECTION_QUEUES.NOTIFICATION,
    ],
    enableHttp: true,
    httpPort: process.env.PORT_NOTIFICATION_SERVICE || 3009,
    corsOrigin: process.env.FRONTEND_URL || 'http://localhost:5173',
  });
  console.log('✅ Notification Service is running with Split RMQ Servers and WebSocket');
  console.log(`Notification WebSocket namespace: ${await app.getUrl()}/notifications`);
}
bootstrap();
