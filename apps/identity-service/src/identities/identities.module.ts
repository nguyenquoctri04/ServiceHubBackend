import { Module } from '@nestjs/common';
import { ClientsModule } from '@nestjs/microservices';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CommonModule, SERVICE_QUEUES, getRabbitMqClientOptions } from '@app/common';
import { IdentitiesController } from './identities.controller';
import { IdentitiesService } from './identities.service';
import { CustomerIdentitiesController } from './customer.identities.controller';
import { CustomerIdentitiesService } from './customer.identities.service';

@Module({
  imports: [
    CommonModule,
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
    ]),
  ],
  controllers: [IdentitiesController, CustomerIdentitiesController],
  providers: [IdentitiesService, CustomerIdentitiesService],
})
export class IdentitiesModule {}