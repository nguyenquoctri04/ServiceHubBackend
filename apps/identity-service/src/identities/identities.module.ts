import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { parseRedisUrl } from '@app/common';
import { IdentitiesController } from './identities.controller';
import { IdentitiesService } from './identities.service';
import { CustomerIdentitiesController } from './customer.identities.controller';
import { CustomerIdentitiesService } from './customer.identities.service';

@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: 'NOTIFICATION_SERVICE',
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) => ({
          transport: Transport.REDIS,
          options: parseRedisUrl(configService.get<string>('REDIS_BROKER_URL')),
        }),
        inject: [ConfigService],
      },
    ]),
  ],
  controllers: [IdentitiesController, CustomerIdentitiesController],
  providers: [IdentitiesService, CustomerIdentitiesService],
})
export class IdentitiesModule {}
