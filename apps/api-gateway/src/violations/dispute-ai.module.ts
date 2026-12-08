import { Module } from '@nestjs/common';
import { CaseAccessGuard } from './case-access.guard';
import { DisputeAiController } from './dispute-ai.controller';

@Module({
  controllers: [DisputeAiController],
  providers: [CaseAccessGuard],
})
export class DisputeAiModule {}
