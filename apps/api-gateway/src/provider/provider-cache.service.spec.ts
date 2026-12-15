import { ForbiddenException } from '@nestjs/common';
import { ProviderCacheService } from './provider-cache.service';
import { ProviderIdentityPatterns } from '@app/common/constants/provider.patterns';

describe('ProviderCacheService', () => {
  const identityClient = {} as any;
  const proxy = {
    send: jest.fn(),
  } as any;

  let service: ProviderCacheService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ProviderCacheService(identityClient, proxy);
  });

  it('resolves the provider selected in the JWT only after ownership is verified', async () => {
    proxy.send.mockResolvedValue({ id: 'provider-b' });

    await expect(
      service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' }),
    ).resolves.toBe('provider-b');

    expect(proxy.send).toHaveBeenCalledWith(
      identityClient,
      { cmd: ProviderIdentityPatterns.GET_BY_ID_FOR_IDENTITY },
      { identityId: 'identity-1', providerId: 'provider-b' },
      undefined,
      10000,
    );
  });

  it('coalesces concurrent lookups for the same identity and provider into a single RPC', async () => {
    let resolveRpc!: (value: { id: string; providerType: string }) => void;
    proxy.send.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const p1 = service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' });
    const p2 = service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' });
    const p3 = service.resolveActiveProviderContext({ id: 'identity-1', providerId: 'provider-b' });

    expect(proxy.send).toHaveBeenCalledTimes(1);

    resolveRpc({ id: 'provider-b', providerType: 'PROPERTY_MANAGER' });

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      'provider-b',
      'provider-b',
      { providerId: 'provider-b', providerType: 'PROPERTY_MANAGER' },
    ]);

    // Subsequent call hits TTL cache without another RPC
    await expect(
      service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' }),
    ).resolves.toBe('provider-b');
    expect(proxy.send).toHaveBeenCalledTimes(1);
  });

  it('clears in-flight state when the RPC fails so subsequent requests can retry', async () => {
    proxy.send
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ id: 'provider-b' });

    const p1 = service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' });
    const p2 = service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' });

    await expect(p1).rejects.toThrow('timeout');
    await expect(p2).rejects.toThrow('timeout');

    await expect(
      service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-b' }),
    ).resolves.toBe('provider-b');
    expect(proxy.send).toHaveBeenCalledTimes(2);
  });

  it('rejects a provider claim when it is not owned by the authenticated identity', async () => {
    proxy.send.mockResolvedValue(null);

    await expect(
      service.resolveActiveProvider({ id: 'identity-1', providerId: 'provider-other' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects a provider request that does not carry an active workspace', async () => {
    await expect(service.resolveActiveProvider({ id: 'identity-1' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    expect(proxy.send).not.toHaveBeenCalled();
  });

  describe('assertProviderApproved', () => {
    it('passes when the selected provider belongs to caller and is ACTIVE', async () => {
      proxy.send.mockResolvedValue({ id: 'provider-1', status: 'ACTIVE' });

      await expect(
        service.assertProviderApproved({ id: 'identity-1', providerId: 'provider-1' }),
      ).resolves.toBeUndefined();
    });

    it('throws ForbiddenException when provider status is PENDING or DISABLE', async () => {
      proxy.send.mockResolvedValue({ id: 'provider-1', status: 'PENDING' });
      await expect(
        service.assertProviderApproved({ id: 'identity-1', providerId: 'provider-1' }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      proxy.send.mockResolvedValue({ id: 'provider-1', status: 'DISABLE' });
      await expect(
        service.assertProviderApproved({ id: 'identity-1', providerId: 'provider-1' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws ForbiddenException when providerId is missing or unowned', async () => {
      await expect(service.assertProviderApproved({ id: 'identity-1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(proxy.send).not.toHaveBeenCalled();

      proxy.send.mockResolvedValue(null);
      await expect(
        service.assertProviderApproved({ id: 'identity-1', providerId: 'provider-other' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
