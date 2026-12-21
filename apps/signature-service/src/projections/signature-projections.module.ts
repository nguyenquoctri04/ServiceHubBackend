import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { SignatureOutboxWorker } from './signature-outbox.worker';
import { SignatureProjectionController } from './signature-projection.controller';
import { SignatureProjectionService } from './signature-projection.service';

@Module({
  imports: [PrismaModule],
  controllers: [SignatureProjectionController],
  providers: [SignatureOutboxWorker, SignatureProjectionService],
  exports: [SignatureOutboxWorker, SignatureProjectionService],
})
export class SignatureProjectionsModule {}
