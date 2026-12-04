import { Module } from '@nestjs/common';
import { ProviderNotificationController } from './provider-notification.controller';

@Module({
  controllers: [ProviderNotificationController],
})
export class ProviderNotificationModule {}
