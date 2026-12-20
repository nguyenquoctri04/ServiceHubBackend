import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { IdentityServiceModule } from './identity-service.module';

async function bootstrap() {
  await bootstrapServiceHubMicroservice(IdentityServiceModule, {
    serviceName: 'identity-service',
    rpcQueue: SERVICE_RPC_QUEUES.IDENTITY,
    legacyQueue: SERVICE_QUEUES.IDENTITY,
    durableQueues: [
      SERVICE_COMMAND_QUEUES.IDENTITY,
      SERVICE_EVENT_QUEUES.IDENTITY,
    ],
  });
  console.log('✅ Identity Service is running with Split RMQ Servers (Ready)');
}
bootstrap();
