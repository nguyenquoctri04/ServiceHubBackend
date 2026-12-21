import { Global, Module } from '@nestjs/common';
import { NotificationProjectionService } from './notification-projection.service';
import { NotificationProjectionController } from './notification-projection.controller';

@Global()
@Module({
  controllers: [NotificationProjectionController],
  providers: [NotificationProjectionService],
  exports: [NotificationProjectionService],
})
export class NotificationProjectionsModule {}
