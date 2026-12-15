import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ProviderActiveGuard } from './provider-active.guard';
import { ProviderCacheService } from './provider-cache.service';

describe('ProviderActiveGuard', () => {
  const providerCache = {
    assertProviderApproved: jest.fn(),
  } as unknown as jest.Mocked<ProviderCacheService>;

  const createContext = (method: string, user?: { id: string; providerId?: string }): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ method, user }),
      }),
    }) as unknown as ExecutionContext;

  let guard: ProviderActiveGuard;

  beforeEach(() => {
    jest.clearAllMocks();
    guard = new ProviderActiveGuard(providerCache);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('allows %s requests without checking approval', async (method) => {
    await expect(guard.canActivate(createContext(method, { id: 'u-1' }))).resolves.toBe(true);
    expect(providerCache.assertProviderApproved).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('enforces assertProviderApproved on %s requests', async (method) => {
    const user = { id: 'u-1', providerId: 'prov-1' };
    providerCache.assertProviderApproved.mockResolvedValue(undefined);

    await expect(guard.canActivate(createContext(method, user))).resolves.toBe(true);
    expect(providerCache.assertProviderApproved).toHaveBeenCalledWith(user);
  });

  it('propagates ForbiddenException when provider is still PENDING', async () => {
    providerCache.assertProviderApproved.mockRejectedValue(
      new ForbiddenException('Hồ sơ nhà cung cấp đang chờ Admin duyệt hoặc chưa được kích hoạt.'),
    );

    await expect(guard.canActivate(createContext('POST', { id: 'u-1', providerId: 'prov-1' }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
