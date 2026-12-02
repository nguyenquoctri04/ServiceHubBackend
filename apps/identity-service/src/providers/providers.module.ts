import { Module } from '@nestjs/common';
import { ClientsModule } from '@nestjs/microservices';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { SERVICE_QUEUES, getRabbitMqClientOptions } from '@app/common';
import { ProvidersController } from './providers.controller';
import { ProvidersService } from './providers.service';
import { LegalDocumentExpiryWorker } from './legal-document-expiry.worker';
import {
  IdentityComplianceController,
  IdentityComplianceService,
} from './identity-compliance.consumer';

@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: 'CONTRACT_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) =>
          getRabbitMqClientOptions(SERVICE_QUEUES.CONTRACT, configService.get<string>('RABBITMQ_URL')),
        inject: [ConfigService],
      },
    ]),
  ],
  controllers: [ProvidersController, IdentityComplianceController],
  providers: [ProvidersService, LegalDocumentExpiryWorker, IdentityComplianceService],
  exports: [ProvidersService, LegalDocumentExpiryWorker, IdentityComplianceService],
})
export class ProvidersModule { }
