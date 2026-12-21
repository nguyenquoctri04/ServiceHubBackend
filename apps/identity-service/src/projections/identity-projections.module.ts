import { Global, Module } from '@nestjs/common';
import { IdentityOutboxWorker } from './identity-outbox.worker';
import { IdentityProjectionProducerService } from './identity-projection-producer.service';

@Global()
@Module({
  providers: [IdentityOutboxWorker, IdentityProjectionProducerService],
  exports: [IdentityOutboxWorker, IdentityProjectionProducerService],
})
export class IdentityProjectionsModule {}
