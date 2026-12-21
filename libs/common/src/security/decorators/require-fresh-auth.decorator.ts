import { SetMetadata } from '@nestjs/common';

export const REQUIRE_FRESH_AUTH_KEY = 'servicehub:require_fresh_auth';

/**
 * D-08: Marks user-facing sensitive mutations requiring fail-closed fresh auth verification (503 if Identity/Redis unavailable).
 * Must NEVER be applied to background workers or service-to-service commands.
 */
export const RequireFreshAuth = () => SetMetadata(REQUIRE_FRESH_AUTH_KEY, true);
