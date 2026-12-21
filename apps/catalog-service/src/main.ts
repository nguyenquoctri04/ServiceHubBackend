import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_COMMAND_QUEUES,
  SERVICE_EVENT_QUEUES,
  SERVICE_PROJECTION_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { CatalogServiceModule } from './catalog-service.module';

async function bootstrap() {
  await bootstrapServiceHubMicroservice(CatalogServiceModule, {
    serviceName: 'catalog-service',
    rpcQueue: SERVICE_RPC_QUEUES.CATALOG,
    legacyQueue: SERVICE_QUEUES.CATALOG,
    durableQueues: [
      SERVICE_COMMAND_QUEUES.CATALOG,
      SERVICE_EVENT_QUEUES.CATALOG,
      SERVICE_PROJECTION_QUEUES.CATALOG,
    ],
  });
  console.log('✅ Catalog Service is running with Split RMQ Servers (Ready)');
}
bootstrap();
