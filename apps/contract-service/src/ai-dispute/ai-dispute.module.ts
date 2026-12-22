import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  getRabbitMqClientOptions,
  SERVICE_QUEUES,
} from '@app/common';
import { TriggersModule } from '../triggers/triggers.module';
import { AiDisputeController } from './ai-dispute.controller';
import { AiDisputeLeasedWorker } from './ai-dispute-leased.worker';
import { AiDisputeService } from './ai-dispute.service';
import { AiDisputeToolsService } from './ai-dispute.tools';
import { AiDisputeWorker } from './ai-dispute.worker';
import { ContractRagService } from './contract-rag.service';
import { EvidenceCollectorService } from './evidence-collector.service';
import { RuleBasedTimelineBuilder } from './rule-based-timeline.builder';

@Module({
  imports: [
    TriggersModule,
    ClientsModule.registerAsync([
      {
        name: 'NOTIFICATION_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) =>
          getRabbitMqClientOptions(
            SERVICE_QUEUES.NOTIFICATION,
            configService.get<string>('RABBITMQ_URL'),
          ),
        inject: [ConfigService],
      },
      {
        name: 'IDENTITY_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) =>
          getRabbitMqClientOptions(
            SERVICE_QUEUES.IDENTITY,
            configService.get<string>('RABBITMQ_URL'),
          ),
        inject: [ConfigService],
      },
      {
        name: 'CATALOG_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) =>
          getRabbitMqClientOptions(
            SERVICE_QUEUES.CATALOG,
            configService.get<string>('RABBITMQ_URL'),
          ),
        inject: [ConfigService],
      },
      {
        name: 'BILLING_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) =>
          getRabbitMqClientOptions(
            SERVICE_QUEUES.BILLING,
            configService.get<string>('RABBITMQ_URL'),
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  controllers: [AiDisputeController],
  providers: [
    ContractRagService,
    EvidenceCollectorService,
    RuleBasedTimelineBuilder,
    AiDisputeToolsService,
    AiDisputeService,
    AiDisputeWorker,
    AiDisputeLeasedWorker,
  ],
  exports: [ContractRagService, AiDisputeService],
})
export class AiDisputeModule {}
