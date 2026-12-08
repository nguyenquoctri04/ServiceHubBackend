export interface EntityVault {
  tokenToName: Map<string, string>;
  tokenToRoute: Map<string, { route: string; title?: string }>;
}

export type EntityVaultNamePrefix = 'TENANT' | 'PROVIDER' | 'USER' | 'ADMIN';

export interface PreSeedNameEntry {
  prefix: EntityVaultNamePrefix;
  realName?: string | null;
}

export function normalizeVietnamese(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

export function createEntityVault(): EntityVault {
  return {
    tokenToName: new Map<string, string>(),
    tokenToRoute: new Map<string, { route: string; title?: string }>(),
  };
}

function getOrAllocateToken(
  vault: EntityVault,
  prefix: string,
  realValue: string,
): string {
  const trimmedVal = realValue.trim();
  if (!trimmedVal) return realValue;

  const normNew = normalizeVietnamese(trimmedVal);
  for (const [existingToken, val] of vault.tokenToName.entries()) {
    if (existingToken.startsWith(`[[${prefix}_`)) {
      if (
        val.toLowerCase() === trimmedVal.toLowerCase() ||
        (normNew.length >= 3 && normalizeVietnamese(val) === normNew)
      ) {
        return existingToken;
      }
    }
  }

  let count = 0;
  for (const key of vault.tokenToName.keys()) {
    if (key.startsWith(`[[${prefix}_`)) {
      count++;
    }
  }
  const newToken = `[[${prefix}_${count + 1}]]`;
  vault.tokenToName.set(newToken, trimmedVal);
  return newToken;
}

/**
 * Pre-seeds known Vietnamese proper names (Customer, Provider, chat senders, Admin)
 * into the bidirectional EntityVault before text pseudonymization.
 */
export function preSeedEntityVault(
  vault: EntityVault,
  entries: PreSeedNameEntry[],
): void {
  if (!vault || !Array.isArray(entries)) return;
  for (const entry of entries) {
    const trimmed = entry?.realName?.trim();
    if (!trimmed || trimmed.length < 2) continue;
    if (
      trimmed.startsWith('Khách #') ||
      trimmed.startsWith('Khách hàng #')
    ) {
      continue;
    }
    getOrAllocateToken(vault, entry.prefix, trimmed);
  }
}

/**
 * Builds a mapping from normalized string characters back to original string indices
 * so accent-insensitive matches replace the exact span in the original text.
 */
function buildNormalizedIndexMap(original: string): {
  normalized: string;
  startOffsets: number[];
  endOffsets: number[];
} {
  let normalized = '';
  const startOffsets: number[] = [];
  const endOffsets: number[] = [];

  for (let i = 0; i < original.length; i++) {
    const ch = original[i];
    const normCh = ch
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'd')
      .toLowerCase();

    for (let j = 0; j < normCh.length; j++) {
      normalized += normCh[j];
      startOffsets.push(i);
      endOffsets.push(i + 1);
    }
  }

  return { normalized, startOffsets, endOffsets };
}

/**
 * Replaces known pre-seeded names (both accented and unaccented) in text
 * with their reversible EntityVault tokens (e.g. [[TENANT_1]], [[PROVIDER_1]]).
 */
export function pseudonymizeNamesWithVault(
  text: string,
  vault: EntityVault,
): string {
  if (!text || typeof text !== 'string') return '';
  if (!vault || vault.tokenToName.size === 0) return text;

  const nameToToken = new Map<string, string>();
  for (const [token, realName] of vault.tokenToName.entries()) {
    if (
      (token.startsWith('[[TENANT_') ||
        token.startsWith('[[PROVIDER_') ||
        token.startsWith('[[USER_') ||
        token.startsWith('[[ADMIN_')) &&
      realName &&
      typeof realName === 'string' &&
      realName.trim().length >= 3 &&
      !realName.startsWith('Khách #') &&
      !realName.startsWith('Khách hàng #')
    ) {
      nameToToken.set(realName.trim(), token);
    }
  }

  const sortedNames = Array.from(nameToToken.keys()).sort(
    (a, b) => b.length - a.length,
  );

  let result = text;
  for (const realName of sortedNames) {
    const token = nameToToken.get(realName)!;

    // 1. Direct case-insensitive match
    const escaped = realName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const directRegex = new RegExp(escaped, 'gi');
    if (directRegex.test(result)) {
      result = result.replace(directRegex, token);
    }

    // 2. Accent-insensitive word-boundary match (supports unaccented Vietnamese names)
    const normName = normalizeVietnamese(realName);
    if (normName.length >= 3) {
      let guard = 0;
      while (guard < 50) {
        guard++;
        const { normalized, startOffsets, endOffsets } =
          buildNormalizedIndexMap(result);
        const matchIdx = normalized.indexOf(normName);
        if (matchIdx === -1) break;

        const matchEnd = matchIdx + normName.length;
        const isWordStart =
          matchIdx === 0 || /[\s,.;:!?()[\]{}"'/<>-]/.test(normalized[matchIdx - 1]);
        const isWordEnd =
          matchEnd === normalized.length ||
          /[\s,.;:!?()[\]{}"'/<>-]/.test(normalized[matchEnd]);

        if (!isWordStart || !isWordEnd) {
          break;
        }

        const origStart = startOffsets[matchIdx];
        const origEnd = endOffsets[matchEnd - 1];
        result = result.slice(0, origStart) + token + result.slice(origEnd);
      }
    }

    // 3. Dropped first character fallback (kept for parity with UniversalSearchService)
    if (normName.length >= 4) {
      const sliced = realName.slice(1);
      const escapedSlice = sliced.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const sliceRegex = new RegExp(escapedSlice, 'gi');
      if (sliceRegex.test(result)) {
        result = result.replace(sliceRegex, token);
      }
    }
  }

  return result;
}

/**
 * Automatically recognizes structural Personal Identifiable Information (PII) in text:
 * - Bank account numbers: stk/tài khoản + 8-18 digits, or 8-18 digits near bank name -> [[BANK_n]]
 * - Tax IDs (MST): mst/mã số thuế + 10-13 digits -> [[TAX_n]]
 * - Email addresses -> [[EMAIL_n]]
 * - Phone numbers: VN mobile (+84/84/0 + 3|5|7|8|9 + 8 digits, with optional spaces/dots/dashes) or landline (02...) -> [[PHONE_n]]
 * - Citizen IDs (CCCD/CMND): explicit keyword or 12/9 digits (excluding round currency amounts like 100000000) -> [[CCCD_n]]
 */
export function tokenizePiiWithVault(text: string, vault: EntityVault): string {
  if (!text || typeof text !== 'string') return '';
  if (!vault) return text;

  let result = text;

  // 1. Bank Account numbers preceded by keywords or adjacent to known bank names
  result = result.replace(
    /(?:stk|số tài khoản|so tai khoan|tài khoản|tai khoan|ngân hàng|bank|acct|vcb|vietcombank|tcb|techcombank|mb\s*bank|bidv|acb|vpbank|tpbank|agribank|sacombank|vietinbank)\s*[:#.-]?\s*(\d{8,18})\b/gi,
    (match, digits) => {
      const token = getOrAllocateToken(vault, 'BANK', digits);
      return match.replace(digits, token);
    },
  );
  result = result.replace(
    /\b(\d{8,18})(?:\s*(?:-|,|\(|tại|tai|của|cua|ngân hàng|ngan hang|nh))?\s*(?:vcb|vietcombank|tcb|techcombank|mb\s*bank|bidv|acb|vpbank|tpbank|agribank|sacombank|vietinbank)\b/gi,
    (match, digits) => {
      const token = getOrAllocateToken(vault, 'BANK', digits);
      return match.replace(digits, token);
    },
  );

  // 2. Tax IDs (Mã số thuế / MST) preceded by keywords
  result = result.replace(
    /(?:mst|mã số thuế|ma so thue|tax id)\s*[:#.-]?\s*(\d{10}(?:-\d{3})?)\b/gi,
    (match, digits) => {
      const token = getOrAllocateToken(vault, 'TAX', digits);
      return match.replace(digits, token);
    },
  );

  // 3. Email addresses
  result = result.replace(
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g,
    (match) => getOrAllocateToken(vault, 'EMAIL', match),
  );

  // 4. Phone numbers (VN mobile with optional spaces/dots/dashes, or VN landline 02x)
  result = result.replace(
    /(?:\+84[\s.-]?|\b84[\s.-]?|\b0)(?:[35789](?:[\s.-]?\d){8}|2\d(?:[\s.-]?\d){8,9})\b/g,
    (match) => getOrAllocateToken(vault, 'PHONE', match),
  );

  // 5a. Citizen IDs preceded by explicit CCCD/CMND keywords (supports spaced digits)
  result = result.replace(
    /(?:cccd|cmnd|căn cước|can cuoc|chứng minh|chung minh)\s*[:#.-]?\s*(\d{3}[\s.-]?\d{3}[\s.-]?\d{3}(?:[\s.-]?\d{3})?)\b/gi,
    (match, digits) => {
      const token = getOrAllocateToken(vault, 'CCCD', digits);
      return match.replace(digits, token);
    },
  );

  // 5b. Standalone 12-digit / 9-digit Citizen IDs (avoid false positives on round currency like 100000000 or currency suffixes)
  result = result.replace(
    /\b(\d{12}|\d{9})\b(?!(?:\s*(?:vnđ|vnd|đồng|dong|đ|d\b|triệu|trieu|nghìn|nghin|k\b|\/tháng)))/gi,
    (match) => {
      if (/0{5,}$/.test(match)) {
        return match;
      }
      return getOrAllocateToken(vault, 'CCCD', match);
    },
  );

  return result;
}

/**
 * Combined helper: replaces pre-seeded Vietnamese proper names first,
 * then tokenizes all structural PII (Bank, Tax, Email, Phone, CCCD).
 */
export function tokenizeAndPseudonymizeWithVault(
  text: string,
  vault: EntityVault,
): string {
  if (!text || typeof text !== 'string') return '';
  const namesReplaced = pseudonymizeNamesWithVault(text, vault);
  return tokenizePiiWithVault(namesReplaced, vault);
}

/**
 * Hydrates EntityVault tokens in a text string back to their original values in RAM.
 */
export function hydrateTextWithVault(
  text: string,
  vault?: EntityVault,
): string {
  if (!text || typeof text !== 'string' || !vault) return text;

  let hydrated = text;
  const sortedTokens = Array.from(vault.tokenToName.entries()).sort(
    (a, b) => b[0].length - a[0].length,
  );
  for (const [token, realValue] of sortedTokens) {
    hydrated = hydrated.split(token).join(realValue);
  }

  const sortedRoutes = Array.from(vault.tokenToRoute.entries()).sort(
    (a, b) => b[0].length - a[0].length,
  );
  for (const [token, routeInfo] of sortedRoutes) {
    hydrated = hydrated.split(token).join(routeInfo.route);
  }

  return hydrated;
}

/**
 * Recursively hydrates all string fields of a JSON-compatible value using EntityVault.
 */
export function hydrateObjectWithVault<T>(value: T, vault?: EntityVault): T {
  if (!vault || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return hydrateTextWithVault(value, vault) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => hydrateObjectWithVault(item, vault)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = hydrateObjectWithVault(v, vault);
    }
    return out as T;
  }
  return value;
}

/**
 * Permanently strips PII and party names for FEW_SHOT_DISPUTE precedent storage.
 * Replaces party names with [BÊN A] / [BÊN B] and redacts structural PII irreversibly.
 */
export function scrubPiiPermanently(
  text: string,
  options?: {
    partyAName?: string | null;
    partyBName?: string | null;
    extraNames?: Array<string | null | undefined>;
  },
): string {
  if (!text || typeof text !== 'string') return '';

  const vault = createEntityVault();
  if (options?.partyAName) {
    preSeedEntityVault(vault, [{ prefix: 'PROVIDER', realName: options.partyAName }]);
  }
  if (options?.partyBName) {
    preSeedEntityVault(vault, [{ prefix: 'TENANT', realName: options.partyBName }]);
  }
  if (options?.extraNames?.length) {
    preSeedEntityVault(
      vault,
      options.extraNames
        .filter((n): n is string => Boolean(n && n.trim()))
        .map((realName) => ({ prefix: 'USER' as const, realName })),
    );
  }

  let scrubbed = tokenizeAndPseudonymizeWithVault(text, vault);

  // Permanently replace reversible vault tokens with irreversible anonymized labels
  scrubbed = scrubbed.replace(/\[\[PROVIDER_\d+\]\]/g, '[BÊN A]');
  scrubbed = scrubbed.replace(/\[\[TENANT_\d+\]\]/g, '[BÊN B]');
  scrubbed = scrubbed.replace(/\[\[(?:USER|ADMIN)_\d+\]\]/g, '[ĐƯƠNG SỰ]');
  scrubbed = scrubbed.replace(/\[\[PHONE_\d+\]\]/g, '[ĐÃ ẨN SĐT]');
  scrubbed = scrubbed.replace(/\[\[EMAIL_\d+\]\]/g, '[ĐÃ ẨN EMAIL]');
  scrubbed = scrubbed.replace(/\[\[CCCD_\d+\]\]/g, '[ĐÃ ẨN CCCD]');
  scrubbed = scrubbed.replace(/\[\[BANK_\d+\]\]/g, '[ĐÃ ẨN STK]');
  scrubbed = scrubbed.replace(/\[\[TAX_\d+\]\]/g, '[ĐÃ ẨN MST]');

  return scrubbed;
}
