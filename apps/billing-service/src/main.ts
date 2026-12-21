import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_PROJECTION_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { BillingServiceModule } from './billing-service.module';

async function bootstrap() {
  await bootstrapServiceHubMicroservice(BillingServiceModule, {
    serviceName: 'billing-service',
    rpcQueue: SERVICE_RPC_QUEUES.BILLING,
    legacyQueue: SERVICE_QUEUES.BILLING,
    durableQueues: [
      SERVICE_COMMAND_QUEUES.BILLING,
      SERVICE_EVENT_QUEUES.BILLING,
      SERVICE_PROJECTION_QUEUES.BILLING,
    ],
  });
  console.log('✅ Billing Service is running with Split RMQ Servers (Ready)');
}
bootstrap();
