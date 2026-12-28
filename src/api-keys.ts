/**
 * Scoped API keys.
 *
 * `API_KEYS` is a semicolon-separated list of `label:scopes:token` entries:
 *
 *   API_KEYS=reader:read:token-one;assistant:read,draft,send:token-two
 *
 * Scopes are hierarchical: read < draft < send < admin. A key with `send`
 * can also read and draft; `admin` can do everything. The legacy `API_KEY` is
 * still accepted and always maps to the admin scope.
 *
 * Tokens must be at least 8 characters. Labels are non-secret identifiers used
 * in audit entries. Invalid entries are ignored (never treated as open access).
 */

export type ApiScope = 'read' | 'draft' | 'send' | 'admin';

export const ALL_SCOPES: readonly ApiScope[] = ['read', 'draft', 'send', 'admin'];
const SCOPE_RANK: Record<ApiScope, number> = { read: 1, draft: 2, send: 3, admin: 4 };
const MIN_TOKEN_LENGTH = 8;
const LABEL_PATTERN = /^[A-Za-z0-9_.-]+$/;

export interface ParsedApiKey {
  label: string;
  token: string;
  scopes: ApiScope[];
  source: 'legacy' | 'env';
}

export interface AuthContext {
  label: string;
  scopes: ApiScope[];
  source: 'legacy' | 'env' | 'session' | 'open';
}

export const OPEN_AUTH: AuthContext = {
  label: 'anonymous',
  scopes: [...ALL_SCOPES],
  source: 'open',
};

export function isApiScope(value: string): value is ApiScope {
  return (ALL_SCOPES as readonly string[]).includes(value);
}

/** Expand a requested scope list down the hierarchy (admin implies send, draft, read). */
export function expandScopes(requested: readonly ApiScope[]): ApiScope[] {
  const set = new Set<ApiScope>(requested);
  if (set.has('admin')) return [...ALL_SCOPES];
  if (set.has('send')) {
    set.add('draft');
    set.add('read');
  }
  if (set.has('draft')) set.add('read');
  return ALL_SCOPES.filter((scope) => set.has(scope));
}

export function hasScope(scopes: readonly ApiScope[], required: ApiScope): boolean {
  return scopes.some((scope) => SCOPE_RANK[scope] >= SCOPE_RANK[required]);
}

/** Parse the `API_KEYS` env value. Invalid or duplicate entries are skipped. */
export function parseApiKeys(raw: string | undefined): ParsedApiKey[] {
  if (!raw || !raw.trim()) return [];
  const keys: ParsedApiKey[] = [];
  const seenLabels = new Set<string>();
  const seenTokens = new Set<string>();

  for (const entry of raw.split(/[;\n]+/)) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const first = trimmed.indexOf(':');
    const second = trimmed.indexOf(':', first + 1);
    if (first <= 0 || second < 0) continue;

    const label = trimmed.slice(0, first).trim();
    const scopePart = trimmed.slice(first + 1, second).trim();
    const token = trimmed.slice(second + 1).trim();
    if (!LABEL_PATTERN.test(label)) continue;
    if (token.length < MIN_TOKEN_LENGTH) continue;

    const requested = scopePart
      .split(',')
      .map((scope) => scope.trim().toLowerCase())
      .filter(Boolean);
    if (requested.length === 0 || requested.some((scope) => !isApiScope(scope))) continue;

    if (seenLabels.has(label) || seenTokens.has(token)) continue;
    seenLabels.add(label);
    seenTokens.add(token);
    keys.push({
      label,
      token,
      scopes: expandScopes(requested as ApiScope[]),
      source: 'env',
    });
  }
  return keys;
}

/** All configured API keys: the legacy API_KEY (admin) plus parsed API_KEYS. */
export function getConfiguredApiKeys(): ParsedApiKey[] {
  const keys: ParsedApiKey[] = [];
  const legacy = (process.env.API_KEY || '').trim();
  if (legacy) {
    keys.push({ label: 'api-key', token: legacy, scopes: [...ALL_SCOPES], source: 'legacy' });
  }
  keys.push(...parseApiKeys(process.env.API_KEYS));
  return keys;
}

/** Whether any API key is configured. Empty means unauthenticated mode. */
export function isApiAuthRequired(): boolean {
  return getConfiguredApiKeys().length > 0;
}

/** Human-readable scope list for error messages and docs. */
export function describeScopes(scopes: readonly ApiScope[]): string {
  return scopes.join(', ');
}
