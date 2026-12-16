import { Module } from '@nestjs/common';
import { MediaController } from './media.controller';
import { MediaService } from './media.service';
import { AuthModule } from '../auth/auth.module';
import { ProviderActiveGuard } from '../provider/provider-active.guard';

@Module({
  imports: [AuthModule],
  controllers: [MediaController],
  providers: [MediaService, ProviderActiveGuard],
  exports: [MediaService],
})
export class MediaModule {}
