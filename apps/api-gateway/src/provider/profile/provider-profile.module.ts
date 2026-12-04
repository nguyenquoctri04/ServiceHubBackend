import { Module } from '@nestjs/common';
import { ProviderProfileController } from './provider-profile.controller';
import { ProviderBffService } from '../provider-bff.service';

@Module({
  controllers: [ProviderProfileController],
  providers: [ProviderBffService],
})
export class ProviderProfileModule {}
