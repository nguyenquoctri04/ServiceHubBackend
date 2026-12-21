import { Module, Global } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { OutboxService } from './outbox.service';
import { InboxService } from './inbox.service';
import { OutboxPollerService } from './outbox-poller.service';
import { ReliabilityRetentionService } from './retention.service';
import { RmqConsumerReliabilityModule } from './rmq-consumer-reliability.module';
import { DomainIdempotencyService } from './domain-idempotency.service';
import { RequestJobService } from './request-job.service';
import { ProjectionCheckpointService } from '../projections/projection-checkpoint.service';

@Global()
@Module({
  imports: [ConfigModule, RmqConsumerReliabilityModule],
  providers: [
    OutboxService,
    InboxService,
    OutboxPollerService,
    ReliabilityRetentionService,
    DomainIdempotencyService,
    RequestJobService,
    ProjectionCheckpointService,
  ],
  exports: [
    OutboxService,
    InboxService,
    OutboxPollerService,
    ReliabilityRetentionService,
    DomainIdempotencyService,
    RequestJobService,
    ProjectionCheckpointService,
    RmqConsumerReliabilityModule,
  ],
})
export class ReliabilityModule {}
