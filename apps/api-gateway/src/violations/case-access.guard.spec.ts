import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { CaseAccessGuard } from './case-access.guard';

describe('CaseAccessGuard (BOLA & Role Isolation)', () => {
  let guard: CaseAccessGuard;
  let mockProviderCache: any;

  beforeEach(() => {
    mockProviderCache = {
      resolveActiveProvider: jest.fn(),
    };
    guard = new CaseAccessGuard(mockProviderCache);
  });

  const makeContext = (user: any): { ctx: ExecutionContext; req: any } => {
    const req: any = { user };
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => req,
      }),
    } as unknown as ExecutionContext;
    return { ctx, req };
  };

  it('allows ADMIN without needing ProviderCacheService', async () => {
    const { ctx, req } = makeContext({ id: 'admin-1', role: 'ADMIN' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.aiActorRole).toBe('ADMIN');
    expect(mockProviderCache.resolveActiveProvider).not.toHaveBeenCalled();
  });

  it('resolves active provider via ProviderCacheService for PROVIDER (never compares user.id directly)', async () => {
    mockProviderCache.resolveActiveProvider.mockResolvedValue('prov-profile-uuid');
    const user = { id: 'identity-uuid', role: 'PROVIDER', providerId: 'prov-profile-uuid' };
    const { ctx, req } = makeContext(user);

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(mockProviderCache.resolveActiveProvider).toHaveBeenCalledWith(user);
    expect(req.aiActorRole).toBe('PROVIDER');
    expect(req.resolvedProviderId).toBe('prov-profile-uuid');
  });

  it('rejects PROVIDER when ProviderCacheService throws ForbiddenException', async () => {
    mockProviderCache.resolveActiveProvider.mockRejectedValue(
      new ForbiddenException('Không có quyền'),
    );
    const { ctx } = makeContext({ id: 'identity-2', role: 'PROVIDER', providerId: 'prov-other' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('allows CUSTOMER to proceed to service-level contract.customerId check', async () => {
    const { ctx, req } = makeContext({ id: 'cust-1', role: 'CUSTOMER' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.aiActorRole).toBe('CUSTOMER');
  });

  it('rejects missing or unknown role with ForbiddenException', async () => {
    const { ctx } = makeContext({ id: 'x', role: 'GUEST' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });
});
