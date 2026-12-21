import 'dotenv/config';
import {
  bootstrapServiceHubMicroservice,
  SERVICE_EVENT_QUEUES,
  SERVICE_QUEUES,
  SERVICE_RPC_QUEUES,
} from '@app/common';
import { AuditServiceModule } from './audit-service.module';

async function bootstrap() {
  await bootstrapServiceHubMicroservice(AuditServiceModule, {
    serviceName: 'audit-service',
    rpcQueue: SERVICE_RPC_QUEUES.AUDIT,
    legacyQueue: SERVICE_QUEUES.AUDIT,
    durableQueues: [SERVICE_EVENT_QUEUES.AUDIT],
  });
  console.log('✅ Audit Service is running with Split RMQ Servers (Ready)');
}
bootstrap();
