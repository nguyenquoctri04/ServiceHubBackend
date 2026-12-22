import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import { getRabbitMqClientOptions, SERVICE_QUEUES } from '@app/common';
import { PrismaModule } from '../prisma/prisma.module';
import { SagaOrchestratorService } from './saga-orchestrator.service';
import { PiiErasureOrchestratorService } from './pii-erasure-orchestrator.service';
import { ContractSagaCommandsController } from './contract-saga-commands.controller';

@Global()
@Module({
  imports: [
    PrismaModule,
    ClientsModule.registerAsync([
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
  controllers: [ContractSagaCommandsController],
  providers: [SagaOrchestratorService, PiiErasureOrchestratorService],
  exports: [SagaOrchestratorService, PiiErasureOrchestratorService],
})
export class ContractSagasModule {}
