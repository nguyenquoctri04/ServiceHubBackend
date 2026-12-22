import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { RpcReplayPolicy } from '@app/common';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { Patterns } from '@app/common/constants/patterns';

@Controller()
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @MessagePattern({ cmd: Patterns.AUTH_REGISTER })
  async register(@Payload() payload: RegisterDto & { ipAddress?: string }) {
    return await this.authService.register(payload);
  }

  @MessagePattern({ cmd: Patterns.AUTH_LOGIN })
  async login(@Payload() payload: LoginDto & { ipAddress?: string }) {
    return await this.authService.login(payload);
  }

  @MessagePattern({ cmd: 'auth.changePassword' })
  async changePassword(@Payload() payload: { userId: string; currentPassword: string; newPassword: string }) {
    return this.authService.changePassword(payload.userId, payload.currentPassword, payload.newPassword);
  }

  @RpcReplayPolicy('FAIL_OPEN')
  @MessagePattern({ cmd: Patterns.AUTH_GET_USER_PROFILE })
  async getUserProfile(@Payload() payload: { userId: string }) {
    return await this.authService.getUserProfile(payload.userId);
  }

  @RpcReplayPolicy('FAIL_CLOSED')
  @MessagePattern({cmd: Patterns.CHECK_USER_ACTIVE})
  async checkUserActive(@Payload() data: {userId: string}) {
    return await this.authService.checkUserActive(data.userId);
  }

  @MessagePattern({ cmd: Patterns.AUTH_SWITCH_PROFILE })
  async switchProfile(@Payload() data: { userId: string, providerId: string }) {
    return await this.authService.switchProfile(data.userId, data.providerId);
  }
}
