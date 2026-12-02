import { Module } from '@nestjs/common';
import { AdminViolationsController } from './admin-violations.controller';

@Module({
  controllers: [AdminViolationsController],
})
export class AdminViolationsModule {}
