import { Global, Module } from '@nestjs/common';
import { ClientsModule } from '@nestjs/microservices';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { getRabbitMqClientOptions, SERVICE_QUEUES } from '@app/common';
import { PrismaModule } from '../prisma/prisma.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { PayOSModule } from '../payos/payos.module';
import { BillingProjectionsModule } from '../projections/billing-projections.module';
import { BillingLeasedWorker } from './billing-leased.worker';
import { RefundReservationService } from './refund-reservation.service';
import { BillingCommandsController } from './billing-commands.controller';

@Global()
@Module({
  imports: [
    PrismaModule,
    InvoicesModule,
    PayOSModule,
    BillingProjectionsModule,
    ClientsModule.registerAsync([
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
    ]),
  ],
  controllers: [BillingCommandsController],
  providers: [RefundReservationService, BillingLeasedWorker],
  exports: [RefundReservationService, BillingLeasedWorker],
})
export class BillingCommandsModule {}
