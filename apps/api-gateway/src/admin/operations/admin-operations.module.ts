import { Module } from '@nestjs/common';
import { DlqReplayService } from '@app/common';
import { AdminOperationsController } from './admin-operations.controller';
import { AdminOperationsService } from './admin-operations.service';

@Module({
  controllers: [AdminOperationsController],
  providers: [AdminOperationsService, DlqReplayService],
  exports: [AdminOperationsService, DlqReplayService],
})
export class AdminOperationsModule {}
