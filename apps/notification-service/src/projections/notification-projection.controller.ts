import { Controller } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { IdentitySyncEventPatterns } from '@app/common';
import { NotificationProjectionService } from './notification-projection.service';

@Controller()
export class NotificationProjectionController {
  constructor(private readonly projectionService: NotificationProjectionService) {}

  @EventPattern(IdentitySyncEventPatterns.USER_DISPLAY_SYNCED)
  async onUserDisplaySynced(@Payload() envelope: any) {
    await this.projectionService.handleUserDisplaySynced(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.PROVIDER_SYNCED)
  async onProviderSynced(@Payload() envelope: any) {
    await this.projectionService.handleProviderSynced(envelope);
  }

  @EventPattern(IdentitySyncEventPatterns.PII_ERASED)
  async onPiiErased(@Payload() envelope: any) {
    await this.projectionService.handlePiiErased(envelope);
  }
}
