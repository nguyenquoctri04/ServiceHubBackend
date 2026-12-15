import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from './roles.guard';

describe('RolesGuard', () => {
  const createReflector = (roles?: string[]) =>
    ({
      getAllAndOverride: jest.fn().mockReturnValue(roles),
    }) as unknown as Reflector;

  const createHttpContext = (user?: { id: string; role?: string }): ExecutionContext =>
    ({
      getType: () => 'http',
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
    }) as unknown as ExecutionContext;

  const createRpcContext = (user?: { id: string; role?: string }): ExecutionContext =>
    ({
      getType: () => 'rpc',
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
      switchToRpc: () => ({
        getData: () => ({ currentUser: user }),
      }),
    }) as unknown as ExecutionContext;

  it('allows requests when no roles metadata is defined', () => {
    const guard = new RolesGuard(createReflector(undefined));
    expect(guard.canActivate(createHttpContext(undefined))).toBe(true);
  });

  it('allows CUSTOMER on CUSTOMER routes and denies CUSTOMER on PROVIDER/ADMIN routes', () => {
    const customerOnlyGuard = new RolesGuard(createReflector(['CUSTOMER']));
    expect(customerOnlyGuard.canActivate(createHttpContext({ id: 'u-1', role: 'CUSTOMER' }))).toBe(true);

    const providerOnlyGuard = new RolesGuard(createReflector(['PROVIDER']));
    expect(() => providerOnlyGuard.canActivate(createHttpContext({ id: 'u-1', role: 'CUSTOMER' }))).toThrow(
      ForbiddenException,
    );

    const adminOnlyGuard = new RolesGuard(createReflector(['ADMIN']));
    expect(() => adminOnlyGuard.canActivate(createHttpContext({ id: 'u-1', role: 'CUSTOMER' }))).toThrow(
      ForbiddenException,
    );
  });

  it('allows PROVIDER on both PROVIDER and CUSTOMER routes (HTTP & RPC), while denying ADMIN routes', () => {
    const customerOnlyGuard = new RolesGuard(createReflector(['CUSTOMER']));
    expect(customerOnlyGuard.canActivate(createHttpContext({ id: 'u-2', role: 'PROVIDER' }))).toBe(true);
    expect(customerOnlyGuard.canActivate(createRpcContext({ id: 'u-2', role: 'PROVIDER' }))).toBe(true);

    const providerOnlyGuard = new RolesGuard(createReflector(['PROVIDER']));
    expect(providerOnlyGuard.canActivate(createHttpContext({ id: 'u-2', role: 'PROVIDER' }))).toBe(true);

    const adminOnlyGuard = new RolesGuard(createReflector(['ADMIN']));
    expect(() => adminOnlyGuard.canActivate(createHttpContext({ id: 'u-2', role: 'PROVIDER' }))).toThrow(
      ForbiddenException,
    );
  });

  it('rejects unauthenticated requests or ADMIN accessing CUSTOMER/PROVIDER-only routes', () => {
    const customerOnlyGuard = new RolesGuard(createReflector(['CUSTOMER']));
    expect(() => customerOnlyGuard.canActivate(createHttpContext(undefined))).toThrow(ForbiddenException);
    expect(() => customerOnlyGuard.canActivate(createHttpContext({ id: 'adm-1', role: 'ADMIN' }))).toThrow(
      ForbiddenException,
    );
  });
});
