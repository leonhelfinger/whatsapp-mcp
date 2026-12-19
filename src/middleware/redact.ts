const SENSITIVE_QUERY_PARAMS = new Set([
  'api_key',
  'apikey',
  'api-key',
  'key',
  'token',
  'access_token',
  'refresh_token',
  'auth',
  'authorization',
  'secret',
  'password',
  'passwd',
  'sig',
  'signature',
  'session',
  'sessionid',
  'session_id',
]);

/**
 * Remove credential-bearing query values from a request URL before logging.
 * Only the matched values change; everything else is left as received.
 */
export function redactUrl(rawUrl: string): string {
  const queryStart = rawUrl.indexOf('?');
  if (queryStart === -1) return rawUrl;

  let base = rawUrl;
  let query = rawUrl.slice(queryStart + 1);
  let hash = '';
  const hashStart = query.indexOf('#');
  if (hashStart !== -1) {
    hash = query.slice(hashStart);
    query = query.slice(0, hashStart);
  }

  let changed = false;
  const parts = query.split('&').filter(Boolean).map((part) => {
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      // Keep the raw key when it is not valid percent-encoding.
    }
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
      changed = true;
      return `${rawKey}=[redacted]`;
    }
    return part;
  });

  if (!changed) return rawUrl;
  base = rawUrl.slice(0, queryStart);
  return `${base}?${parts.join('&')}${hash}`;
}

/** Session ids are capabilities; show only enough to correlate log lines. */
export function maskSessionId(value: unknown): string {
  if (typeof value !== 'string' || !value || value === 'none') return 'none';
  return value.length > 8 ? `${value.slice(0, 8)}…` : value;
}
