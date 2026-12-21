import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_PROJECTION_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { SignatureServiceModule } from './signature-service.module';

async function bootstrap() {
  await bootstrapServiceHubMicroservice(SignatureServiceModule, {
    serviceName: 'signature-service',
    rpcQueue: SERVICE_RPC_QUEUES.SIGNATURE,
    legacyQueue: SERVICE_QUEUES.SIGNATURE,
    durableQueues: [
      SERVICE_COMMAND_QUEUES.SIGNATURE,
      SERVICE_EVENT_QUEUES.SIGNATURE,
      SERVICE_PROJECTION_QUEUES.SIGNATURE,
    ],
  });
  console.log('✅ Signature Service is running with Split RMQ Servers (Ready)');
}
bootstrap();
