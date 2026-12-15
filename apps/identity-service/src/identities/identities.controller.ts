import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import {
  IdentityNotificationPatterns,
  NotificationTargetTypeValue,
  ProviderIdentityPatterns,
} from '@app/common';
import { AdminIdentityPatterns } from '@app/common/constants/admin.identity.patterns';
import { IdentitiesService } from './identities.service';
import { UpdateProfileDto } from './dto/update-profile.dto';

@Controller()
export class IdentitiesController {
  constructor(private readonly identitiesService: IdentitiesService) {}

  @MessagePattern({ cmd: 'identities.getProfile' })
  async getProfile(@Payload('id') id: string) {
    return await this.identitiesService.getProfile(id);
  }

  @MessagePattern({ cmd: 'identities.getMyProfile' })
  async getMyProfile(@Payload('id') id: string) {
    return await this.identitiesService.getMyProfile(id);
  }

  @MessagePattern({ cmd: 'identities.updateProfile' })
  async updateProfile(@Payload() payload: { id: string, dto: UpdateProfileDto }) {
    return await this.identitiesService.updateProfile(payload.id, payload.dto);
  }

  @MessagePattern({ cmd: IdentityNotificationPatterns.RESOLVE_RECIPIENTS })
  async resolveNotificationRecipients(
    @Payload()
    payload: {
      targetType: NotificationTargetTypeValue;
      targetRole?: string;
      recipientIds?: string[];
    },
  ) {
    return this.identitiesService.resolveNotificationRecipients(payload);
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.IDENTITIES_BATCH })
  async getIdentitiesBatch(@Payload() payload: { identityIds: string[] }) {
    return this.identitiesService.getIdentitiesBatch(payload?.identityIds || []);
  }

  @MessagePattern({ cmd: ProviderIdentityPatterns.GET_CUSTOMER_BY_ID })
  async getCustomerById(@Payload() payload: { customerId: string }) {
    const list = await this.identitiesService.getIdentitiesBatch([payload?.customerId]);
    return list[0] || null;
  }

  @MessagePattern({ cmd: AdminIdentityPatterns.ADMIN_USERS_FIND_ALL })
  async adminFindAll(
    @Payload()
    payload: {
      role?: string;
      status?: string;
      isEkycVerified?: string;
      providerStatus?: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'DISABLE';
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    return this.identitiesService.adminFindAll(payload || {});
  }

  @MessagePattern({ cmd: AdminIdentityPatterns.ADMIN_USERS_STATS })
  async adminGetStats() {
    return this.identitiesService.adminGetStats();
  }

  @MessagePattern({ cmd: AdminIdentityPatterns.ADMIN_USERS_FIND_ONE })
  async adminFindOne(@Payload() payload: { id: string }) {
    return this.identitiesService.adminFindOne(payload?.id);
  }

  @MessagePattern({ cmd: AdminIdentityPatterns.ADMIN_USERS_UPDATE_STATUS })
  async adminUpdateStatus(
    @Payload() payload: {
      id: string;
      status: 'ACTIVE' | 'SUSPENDED';
      adminUserId?: string;
      currentUser?: { id?: string };
    },
  ) {
    return this.identitiesService.adminUpdateStatus(
      payload?.id,
      payload?.status,
      payload?.adminUserId ?? payload?.currentUser?.id,
    );
  }
}

