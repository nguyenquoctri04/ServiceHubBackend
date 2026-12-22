import { Inject, Injectable, UnauthorizedException, HttpException } from '@nestjs/common';
import { GatewayProxyService } from '../proxy/gateway-proxy.service';
import { ClientProxy } from '@nestjs/microservices';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { RedisService, SecureRpcService, NotificationPatterns } from "@app/common";
import { Patterns } from "@app/common/constants/patterns";
import { CustomerPatterns } from "@app/common/constants/customer.patterns";
import { AuthenticatedUser, JwtPayload } from "@app/common/types/authenticated-user.type";
import { AuditEmitterService } from "../shared/audit-emitter.service";

@Injectable()
export class AuthService {
  constructor(
    @Inject("IDENTITY_SERVICE") private readonly identityClient: ClientProxy,
    @Inject('NOTIFICATION_SERVICE') private readonly notificationClient: ClientProxy,
    private readonly secureRpc: SecureRpcService,
    private readonly proxy: GatewayProxyService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    private readonly auditEmitter: AuditEmitterService,
  ) {}

  async getBanks() {
    return this.proxy.send(
      this.identityClient,
      { cmd: CustomerPatterns.GET_BANKS },
      {},
    );
  }

  async register(registerDto: RegisterDto, ipAddress?: string) {
    try {
      const result = await this.proxy.send(
        this.identityClient,
        { cmd: Patterns.AUTH_REGISTER },
        { ...registerDto, ipAddress },
      );
      this.auditEmitter.emit({
        serviceName: 'identity-service',
        action:      'CREATE',
        entityType:  'Identity',
        ipAddress,
        description: `Đăng ký tài khoản mới: ${registerDto.email}`,
      });
      return result;
    } catch (err: any) {
      console.error("RPC Error in register:", err);
      const errMsg = err?.message || err?.response?.message || err || "Unknown RPC Error";
      this.auditEmitter.emit({
        serviceName: 'identity-service',
        action:      'OTHER',
        entityType:  'Identity',
        ipAddress,
        description: `Đăng ký thất bại: ${registerDto.email} — ${errMsg}`,
      });
      throw new HttpException(errMsg, err?.status || err?.statusCode || 400);
    }
  }

  async login(loginDto: LoginDto, ipAddress?: string) {
    let response: any;
    try {
      response = await this.proxy.send(
        this.identityClient,
        { cmd: Patterns.AUTH_LOGIN },
        { ...loginDto, ipAddress },
      );
    } catch (err: any) {
      console.error("RPC Error in login:", err);
      const errMsg = err?.message || err?.response?.message || err || "Unknown RPC Error";
      this.auditEmitter.emit({
        serviceName: 'identity-service',
        action:      'LOGIN_FAILED',
        entityType:  'Identity',
        ipAddress,
        description: `Đăng nhập thất bại: ${loginDto.email}`,
      });
      throw new HttpException(errMsg, err?.status || err?.statusCode || 401);
    }

    const userPayload = response.user || response;
    const tokens = await this.generateTokens(userPayload, true, ipAddress);

    this.auditEmitter.emit({
      userId:      userPayload.id,
      serviceName: 'identity-service',
      action:      'LOGIN',
      entityType:  'Identity',
      entityId:    userPayload.id,
      ipAddress,
      description: `Đăng nhập thành công: ${userPayload.email}`,
    });

    return tokens;
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string, ipAddress?: string) {
    let result: any;
    try {
      result = await this.proxy.send(
        this.identityClient,
        { cmd: 'auth.changePassword' },
        { userId, currentPassword, newPassword },
      );
    } catch (err: any) {
      const message = err?.message || err?.response?.message || 'Không thể đổi mật khẩu';
      const status = err?.statusCode || err?.status || 400;
      this.auditEmitter.emit({
        userId,
        serviceName: 'identity-service',
        action:      'OTHER',
        entityType:  'Identity',
        entityId:    userId,
        ipAddress,
        description: `Đổi mật khẩu thất bại — ${message}`,
      });
      throw new HttpException(message, status);
    }

    await Promise.all([
      this.redisService.del(`access_token:${userId}`),
      this.redisService.del(`refresh_token:${userId}`),
      this.redisService.del(`user_active:${userId}`),
    ]);

    this.auditEmitter.emit({
      userId,
      serviceName: 'identity-service',
      action:      'UPDATE',
      entityType:  'Identity',
      entityId:    userId,
      ipAddress,
      description: 'Đổi mật khẩu thành công',
    });

    return { ...result, message: 'Đổi mật khẩu thành công. Vui lòng đăng nhập lại.' };
  }

  async refreshToken(refreshToken: string) {
    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify(refreshToken);
    } catch (e) {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    const userId = payload.sub;
    // Check if refresh token exists in Redis
    const storedToken = await this.redisService.get(`refresh_token:${userId}`);
    if (!storedToken || storedToken !== refreshToken) {
      throw new UnauthorizedException("Refresh token is invalid or revoked");
    }

    const user = await this.proxy.send<AuthenticatedUser>(
      this.identityClient,
      { cmd: Patterns.AUTH_GET_USER_PROFILE },
      { userId },
    );
    // Keep the provider profile selected before refresh when the token has one.
    if (payload.providerId) {
      user.providerId = payload.providerId;
    }
    return await this.generateTokens(user);
  }

  async switchProfile(currentUser: AuthenticatedUser, providerId: string) {
    let response: any;
    try {
      response = await this.proxy.send(
        this.identityClient,
        { cmd: Patterns.AUTH_SWITCH_PROFILE },
        { userId: currentUser.id, providerId },
      );
    } catch (err: any) {
      console.error("RPC Error in switchProfile:", err);
      const errMsg = err?.message || err?.response?.message || err || "Failed to switch profile";
      throw new HttpException(errMsg, err?.status || err?.statusCode || 403);
    }

    if (!response || !response.success) {
        throw new HttpException("You do not have access to this profile", 403);
    }

    const updatedUser: AuthenticatedUser = { ...currentUser, role: 'PROVIDER', providerId };
    this.auditEmitter.emit({
      userId: currentUser.id,
      serviceName: 'identity-service',
      action: 'SWITCH_PROVIDER_PROFILE',
      entityType: 'ProviderProfile',
      entityId: providerId,
      description: `Chuyển không gian làm việc sang nhà cung cấp ${providerId}`,
    });
    return await this.generateTokens(updatedUser);
  }

  async logout(userId?: string) {
    if (userId) {
      await this.redisService.del(`access_token:${userId}`);
      await this.redisService.del(`refresh_token:${userId}`);
      await this.redisService.del(`user_active:${userId}`);
      this.auditEmitter.emit({
        userId,
        serviceName: 'identity-service',
        action:      'LOGOUT',
        entityType:  'Identity',
        entityId:    userId,
        description: 'Đăng xuất',
      });
    }
  }

  private async generateTokens(user: AuthenticatedUser, isNewLogin = false, ipAddress?: string) {
    const normalizedUser: AuthenticatedUser = {
      ...user,
      isEkycVerified: user.isEkycVerified ?? false,
      providerId: user.providerId ?? null,
    };
    const payload = {
      sub: normalizedUser.id,
      role: normalizedUser.role,
      email: normalizedUser.email,
      isEkycVerified: normalizedUser.isEkycVerified,
      providerId: normalizedUser.providerId,
    };

    const accessToken = this.jwtService.sign(payload, { expiresIn: "15m" });
    const refreshToken = this.jwtService.sign(payload, { expiresIn: "7d" });
    const hadPreviousSession = isNewLogin
      ? Boolean(await this.redisService.get(`refresh_token:${normalizedUser.id}`))
      : false;

    // Persist new session tokens BEFORE emitting SESSION_DISPLACED so the old session
    // is already revoked even if notification delivery is delayed or fails (§5.4.2).
    await this.redisService.set(
      `access_token:${normalizedUser.id}`,
      accessToken,
      15 * 60,
    );

    await this.redisService.set(
      `refresh_token:${normalizedUser.id}`,
      refreshToken,
      7 * 24 * 60 * 60,
    );

    await this.redisService.set(
      `user_active:${normalizedUser.id}`,
      '1',
      60,
    );

    if (hadPreviousSession) {
      this.secureRpc.emit(
        this.notificationClient,
        NotificationPatterns.SESSION_DISPLACED,
        { userId: normalizedUser.id, ip: ipAddress },
      );
    }

    return {
      accessToken,
      refreshToken,
      user: normalizedUser,
    };
  }
}
