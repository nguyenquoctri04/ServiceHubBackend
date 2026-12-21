import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_PROJECTION_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { ContractServiceModule } from './contract-service.module';

async function bootstrap() {
  await bootstrapServiceHubMicroservice(ContractServiceModule, {
    serviceName: 'contract-service',
    rpcQueue: SERVICE_RPC_QUEUES.CONTRACT,
    legacyQueue: SERVICE_QUEUES.CONTRACT,
    durableQueues: [
      SERVICE_COMMAND_QUEUES.CONTRACT,
      SERVICE_EVENT_QUEUES.CONTRACT,
      SERVICE_PROJECTION_QUEUES.CONTRACT,
    ],
  });
  console.log('✅ Contract Service is running with Split RMQ Servers (Ready)');
}
bootstrap();
