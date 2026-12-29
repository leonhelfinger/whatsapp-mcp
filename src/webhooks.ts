import crypto from 'node:crypto';
import { getDatabase } from './db/index.js';
import {
  APP_EVENT_TYPES,
  eventMatchesFilter,
  onAppEvent,
  type AppEvent,
} from './events.js';
import { logger } from './logger.js';

export interface WebhookEndpoint {
  id: string;
  url: string;
  description: string | null;
  secret: string;
  bearer_token: string | null;
  account_ids: string[] | null;
  events: string[];
  enabled: boolean;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  last_success_at: number | null;
  last_failure_at: number | null;
}

interface WebhookEndpointRow
  extends Omit<WebhookEndpoint, 'events' | 'enabled' | 'account_ids'> {
  events: string;
  enabled: number;
  account_ids: string | null;
}

export type WebhookDeliveryStatus = 'pending' | 'delivering' | 'delivered' | 'failed';

export interface WebhookDelivery {
  id: string;
  endpoint_id: string;
  event_id: string | null;
  event_type: string;
  payload: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  response_status: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
}

const KNOWN_EVENTS = new Set<string>(APP_EVENT_TYPES);

export function isWebhookDispatcherEnabled(): boolean {
  const raw = (process.env.WEBHOOKS_ENABLED || '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'disabled'].includes(raw);
}

export function getWebhookPollIntervalMs(): number {
  const parsed = Number.parseInt(process.env.WEBHOOK_POLL_INTERVAL_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10_000;
  return Math.max(1_000, Math.min(parsed, 300_000));
}

export function getWebhookMaxAttempts(): number {
  const parsed = Number.parseInt(process.env.WEBHOOK_MAX_ATTEMPTS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 5;
  return Math.max(1, Math.min(parsed, 20));
}

export function getWebhookRetryBaseMs(): number {
  const parsed = Number.parseInt(process.env.WEBHOOK_RETRY_BASE_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 30_000;
  return Math.max(1_000, Math.min(parsed, 3_600_000));
}

export function getWebhookTimeoutMs(): number {
  const parsed = Number.parseInt(process.env.WEBHOOK_TIMEOUT_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10_000;
  return Math.max(1_000, Math.min(parsed, 60_000));
}

export function webhookBackoffMs(attempts: number): number {
  return Math.min(
    10 * 60 * 1000,
    getWebhookRetryBaseMs() * Math.pow(2, Math.max(0, attempts))
  );
}

function validateEvents(events: unknown): string[] {
  if (events === undefined || events === null) return ['*'];
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('events must be a non-empty array of event names (or ["*"]).');
  }
  const output: string[] = [];
  for (const raw of events) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (!value) continue;
    if (value === '*' || KNOWN_EVENTS.has(value)) {
      if (!output.includes(value)) output.push(value);
      continue;
    }
    if (value.endsWith('.*')) {
      const prefix = value.slice(0, -1);
      if ([...KNOWN_EVENTS].some((type) => type.startsWith(prefix))) {
        if (!output.includes(value)) output.push(value);
        continue;
      }
    }
    throw new Error(
      `Unknown event "${value}". Valid events: ${APP_EVENT_TYPES.join(', ')}, or prefix wildcards like "message.*".`
    );
  }
  if (output.length === 0) throw new Error('No valid event names were provided.');
  return output;
}

function validateWebhookUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) throw new Error('Webhook url is required.');
  if (trimmed.length > 2048) throw new Error('Webhook url is too long.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid webhook url: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Webhook url must use http or https.');
  }
  return trimmed;
}

function validateBearerToken(token: unknown): string | null {
  if (token === undefined || token === null) return null;
  if (typeof token !== 'string') {
    throw new Error('bearer_token must be a string.');
  }
  const value = token.trim();
  if (!value) return null;
  if (value.length > 4096) {
    throw new Error('bearer_token is too long (maximum 4096 characters).');
  }
  if (/[\r\n]/.test(value) || !/^[\x21-\x7E]+$/.test(value)) {
    throw new Error('bearer_token must contain only visible ASCII characters and no whitespace.');
  }
  return value;
}

function validateAccountIds(accountIds: unknown): string[] | null {
  if (accountIds === undefined || accountIds === null) return null;
  if (!Array.isArray(accountIds)) {
    throw new Error('account_ids must be an array of account ids.');
  }
  const output: string[] = [];
  for (const raw of accountIds) {
    if (typeof raw !== 'string') {
      throw new Error('account_ids must contain only strings.');
    }
    const value = raw.trim();
    if (!value) continue;
    if (value.length > 128) {
      throw new Error('An account id in account_ids is too long.');
    }
    if (!output.includes(value)) output.push(value);
  }
  return output.length > 0 ? output : null;
}

/**
 * Whether an endpoint's account allowlist permits an event account. No filter
 * means every account (including legacy events with no account_id); when a
 * filter is set, missing/unknown/unlisted accounts are never delivered.
 */
export function webhookAllowsAccount(
  endpoint: Pick<WebhookEndpoint, 'account_ids'>,
  accountId: string | null | undefined
): boolean {
  const allowed = endpoint.account_ids;
  if (!allowed || allowed.length === 0) return true;
  if (!accountId || !accountId.trim()) return false;
  return allowed.includes(accountId);
}

function webhookPayloadAccountId(payload: string): string | null {
  try {
    const parsed = JSON.parse(payload) as { account_id?: unknown };
    return typeof parsed.account_id === 'string' && parsed.account_id.trim()
      ? parsed.account_id
      : null;
  } catch {
    return null;
  }
}

function toEndpoint(row: WebhookEndpointRow): WebhookEndpoint {
  let events: string[] = ['*'];
  try {
    const parsed = JSON.parse(row.events);
    if (Array.isArray(parsed)) events = parsed.map(String);
  } catch {
    events = ['*'];
  }
  let accountIds: string[] | null = null;
  if (row.account_ids) {
    try {
      const parsed = JSON.parse(row.account_ids);
      if (Array.isArray(parsed)) {
        const values = parsed
          .map((value) => String(value).trim())
          .filter(Boolean);
        accountIds = values.length > 0 ? Array.from(new Set(values)) : null;
      }
    } catch {
      accountIds = null;
    }
  }
  return {
    ...row,
    events,
    enabled: Boolean(row.enabled),
    bearer_token: row.bearer_token || null,
    account_ids: accountIds,
  };
}

export interface CreateWebhookInput {
  url: string;
  events?: string[];
  description?: string | null;
  secret?: string | null;
  bearerToken?: string | null;
  accountIds?: string[] | null;
  createdBy?: string | null;
  now?: number;
}

export function createWebhookEndpoint(input: CreateWebhookInput): WebhookEndpoint {
  const now = input.now ?? Date.now();
  const url = validateWebhookUrl(input.url);
  const events = validateEvents(input.events);
  let secret = (input.secret || '').trim();
  if (secret) {
    if (secret.length < 16) {
      throw new Error('A custom webhook secret must be at least 16 characters.');
    }
  } else {
    secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
  }
  const bearerToken = validateBearerToken(input.bearerToken);
  const accountIds = validateAccountIds(input.accountIds);
  const id = `wh_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  getDatabase()
    .prepare(
      `INSERT INTO webhook_endpoints
        (id, url, description, secret, bearer_token, account_ids, events, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    )
    .run(
      id,
      url,
      input.description ?? null,
      secret,
      bearerToken,
      accountIds ? JSON.stringify(accountIds) : null,
      JSON.stringify(events),
      input.createdBy ?? null,
      now,
      now
    );
  return getWebhookEndpoint(id)!;
}

export function getWebhookEndpoint(id: string): WebhookEndpoint | null {
  const row = getDatabase()
    .prepare('SELECT * FROM webhook_endpoints WHERE id = ?')
    .get(id) as WebhookEndpointRow | undefined;
  return row ? toEndpoint(row) : null;
}

export function listWebhookEndpoints(): WebhookEndpoint[] {
  const rows = getDatabase()
    .prepare('SELECT * FROM webhook_endpoints ORDER BY created_at DESC, id DESC')
    .all() as WebhookEndpointRow[];
  return rows.map(toEndpoint);
}

export interface UpdateWebhookInput {
  url?: string;
  events?: string[];
  description?: string | null;
  enabled?: boolean;
  secret?: string | null;
  bearerToken?: string | null;
  accountIds?: string[] | null;
  now?: number;
}

export function updateWebhookEndpoint(id: string, patch: UpdateWebhookInput): WebhookEndpoint {
  const current = getWebhookEndpoint(id);
  if (!current) throw new Error(`Webhook "${id}" was not found.`);
  const now = patch.now ?? Date.now();
  const url = patch.url === undefined ? current.url : validateWebhookUrl(patch.url);
  const events = patch.events === undefined ? current.events : validateEvents(patch.events);
  let secret = current.secret;
  if (patch.secret !== undefined && patch.secret !== null) {
    const candidate = patch.secret.trim();
    if (candidate.length < 16) {
      throw new Error('A custom webhook secret must be at least 16 characters.');
    }
    secret = candidate;
  }
  const description =
    patch.description === undefined ? current.description : patch.description;
  const enabled = patch.enabled === undefined ? current.enabled : patch.enabled;
  const bearerToken =
    patch.bearerToken === undefined
      ? current.bearer_token
      : validateBearerToken(patch.bearerToken);
  const accountIds =
    patch.accountIds === undefined
      ? current.account_ids
      : validateAccountIds(patch.accountIds);
  getDatabase()
    .prepare(
      `UPDATE webhook_endpoints
       SET url = ?, description = ?, secret = ?, bearer_token = ?, account_ids = ?,
           events = ?, enabled = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      url,
      description ?? null,
      secret,
      bearerToken,
      accountIds ? JSON.stringify(accountIds) : null,
      JSON.stringify(events),
      enabled ? 1 : 0,
      now,
      id
    );
  return getWebhookEndpoint(id)!;
}

export function deleteWebhookEndpoint(id: string, now: number = Date.now()): boolean {
  const current = getWebhookEndpoint(id);
  if (!current) return false;
  const db = getDatabase();
  db.transaction(() => {
    db.prepare(
      `UPDATE webhook_deliveries
       SET status = 'failed', last_error = 'Endpoint deleted', updated_at = ?
       WHERE endpoint_id = ? AND status IN ('pending', 'delivering')`
    ).run(now, id);
    db.prepare('DELETE FROM webhook_endpoints WHERE id = ?').run(id);
  })();
  return true;
}

export function summarizeWebhookEndpoint(
  endpoint: WebhookEndpoint,
  includeSecret: boolean = false
) {
  const { secret, bearer_token, ...rest } = endpoint;
  return {
    ...rest,
    has_secret: Boolean(secret),
    has_bearer_token: Boolean(bearer_token),
    ...(includeSecret ? { secret } : {}),
  };
}

export interface EnqueueDeliveriesOptions {
  now?: number;
  maxAttempts?: number;
}

/** Queue one delivery per enabled, matching endpoint for an application event. */
export function enqueueWebhookDeliveries(
  event: AppEvent,
  options: EnqueueDeliveriesOptions = {}
): WebhookDelivery[] {
  if (!isWebhookDispatcherEnabled()) return [];
  const now = options.now ?? Date.now();
  const db = getDatabase();
  const endpoints = listWebhookEndpoints().filter(
    (endpoint) =>
      endpoint.enabled &&
      eventMatchesFilter(event.type, endpoint.events) &&
      webhookAllowsAccount(endpoint, event.account_id)
  );
  if (endpoints.length === 0) return [];
  const payload = JSON.stringify(event);
  const insert = db.prepare(
    `INSERT INTO webhook_deliveries (
      id, endpoint_id, event_id, event_type, payload, status, attempts, max_attempts,
      next_attempt_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`
  );
  const created: WebhookDelivery[] = [];
  for (const endpoint of endpoints) {
    const id = `whd_${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}`;
    insert.run(
      id,
      endpoint.id,
      event.id,
      event.type,
      payload,
      options.maxAttempts ?? getWebhookMaxAttempts(),
      now,
      now,
      now
    );
    created.push(getWebhookDelivery(id)!);
  }
  return created;
}

export function getWebhookDelivery(id: string): WebhookDelivery | null {
  const row = getDatabase()
    .prepare('SELECT * FROM webhook_deliveries WHERE id = ?')
    .get(id) as WebhookDelivery | undefined;
  return row ?? null;
}

export interface ListWebhookDeliveriesOptions {
  endpointId?: string;
  status?: WebhookDeliveryStatus | 'all';
  limit?: number;
}

export function listWebhookDeliveries(options: ListWebhookDeliveriesOptions = {}): WebhookDelivery[] {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.endpointId) {
    clauses.push('endpoint_id = ?');
    params.push(options.endpointId);
  }
  if (options.status && options.status !== 'all') {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return getDatabase()
    .prepare(
      `SELECT * FROM webhook_deliveries ${where}
       ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(...params, limit) as WebhookDelivery[];
}

export function summarizeWebhookDelivery(delivery: WebhookDelivery) {
  return {
    delivery_id: delivery.id,
    endpoint_id: delivery.endpoint_id,
    event_id: delivery.event_id,
    event_type: delivery.event_type,
    status: delivery.status,
    attempts: delivery.attempts,
    max_attempts: delivery.max_attempts,
    next_attempt_at: new Date(delivery.next_attempt_at).toISOString(),
    response_status: delivery.response_status,
    last_error: delivery.last_error,
    created_at: new Date(delivery.created_at).toISOString(),
    updated_at: new Date(delivery.updated_at).toISOString(),
    delivered_at:
      delivery.delivered_at === null ? null : new Date(delivery.delivered_at).toISOString(),
  };
}

/** HMAC-SHA256 over `${timestamp}.${rawBody}`; returned as lowercase hex. */
export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
}

export function webhookSignatureHeader(
  secret: string,
  timestamp: string,
  rawBody: string
): string {
  return `sha256=${signWebhookPayload(secret, timestamp, rawBody)}`;
}

export function retryWebhookDelivery(id: string, now: number = Date.now()): WebhookDelivery {
  const delivery = getWebhookDelivery(id);
  if (!delivery) throw new Error(`Webhook delivery "${id}" was not found.`);
  if (delivery.status === 'delivered') {
    throw new Error(`Webhook delivery "${id}" was already delivered.`);
  }
  if (delivery.status === 'delivering') {
    throw new Error(`Webhook delivery "${id}" is in flight; try again in a moment.`);
  }
  getDatabase()
    .prepare(
      `UPDATE webhook_deliveries
       SET status = 'pending', attempts = 0, last_error = NULL, next_attempt_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(now, now, id);
  return getWebhookDelivery(id)!;
}

export interface DeliverWebhookOptions {
  fetchImpl?: typeof fetch;
  now?: number;
}

export type WebhookAttemptResult =
  | { delivery_id: string; outcome: 'delivered'; response_status: number }
  | { delivery_id: string; outcome: 'retried'; attempts: number; response_status: number | null; error: string }
  | { delivery_id: string; outcome: 'failed'; attempts: number; response_status: number | null; error: string }
  | { delivery_id: string; outcome: 'skipped'; reason: string };

/** Attempt one delivery. Retries are scheduled with exponential backoff. */
export async function deliverWebhookDelivery(
  id: string,
  options: DeliverWebhookOptions = {}
): Promise<WebhookAttemptResult> {
  const now = options.now ?? Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  const db = getDatabase();
  const claimed = db
    .prepare(
      `UPDATE webhook_deliveries SET status = 'delivering', updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .run(now, id);
  if (Number(claimed.changes) === 0) {
    return { delivery_id: id, outcome: 'skipped', reason: 'not pending' };
  }
  const delivery = getWebhookDelivery(id)!;
  const endpoint = getWebhookEndpoint(delivery.endpoint_id);
  const attempts = delivery.attempts + 1;
  const redact = (message: string): string => {
    const token = endpoint?.bearer_token;
    return token ? message.split(token).join('[redacted]') : message;
  };

  const fail = (
    error: string,
    responseStatus: number | null
  ): WebhookAttemptResult => {
    const safeError = redact(error);
    if (attempts >= delivery.max_attempts) {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'failed', attempts = ?, response_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      ).run(attempts, responseStatus, safeError.slice(0, 1000), now, id);
      db.prepare('UPDATE webhook_endpoints SET last_failure_at = ? WHERE id = ?').run(
        now,
        delivery.endpoint_id
      );
      return {
        delivery_id: id,
        outcome: 'failed',
        attempts,
        response_status: responseStatus,
        error: safeError,
      };
    }
    const nextAttemptAt = now + webhookBackoffMs(attempts);
    db.prepare(
      `UPDATE webhook_deliveries
       SET status = 'pending', attempts = ?, response_status = ?, last_error = ?,
           next_attempt_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(attempts, responseStatus, safeError.slice(0, 1000), nextAttemptAt, now, id);
    db.prepare('UPDATE webhook_endpoints SET last_failure_at = ? WHERE id = ?').run(
      now,
      delivery.endpoint_id
    );
    return {
      delivery_id: id,
      outcome: 'retried',
      attempts,
      response_status: responseStatus,
      error: safeError,
    };
  };

  if (!endpoint || !endpoint.enabled) {
    const error = endpoint ? 'Endpoint disabled' : 'Endpoint deleted';
    db.prepare(
      `UPDATE webhook_deliveries
       SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
       WHERE id = ?`
    ).run(attempts, error, now, id);
    db.prepare('UPDATE webhook_endpoints SET last_failure_at = ? WHERE id = ?').run(
      now,
      delivery.endpoint_id
    );
    return {
      delivery_id: id,
      outcome: 'failed',
      attempts,
      response_status: null,
      error,
    };
  }

  const payloadAccountId = webhookPayloadAccountId(delivery.payload);
  if (!webhookAllowsAccount(endpoint, payloadAccountId)) {
    const error = `Account filter excluded delivery (account ${
      payloadAccountId ? `"${payloadAccountId}"` : 'unknown'
    })`;
    db.prepare(
      `UPDATE webhook_deliveries
       SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
       WHERE id = ?`
    ).run(attempts, error.slice(0, 1000), now, id);
    return {
      delivery_id: id,
      outcome: 'failed',
      attempts,
      response_status: null,
      error,
    };
  }

  const timestamp = String(Math.floor(now / 1000));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'whatsapp-mcp-webhooks/1.0',
    'x-webhook-id': delivery.id,
    'x-webhook-event': delivery.event_type,
    'x-webhook-timestamp': timestamp,
    'x-webhook-signature': webhookSignatureHeader(endpoint.secret, timestamp, delivery.payload),
    'x-webhook-attempt': String(attempts),
  };
  if (endpoint.bearer_token) {
    headers.authorization = `Bearer ${endpoint.bearer_token}`;
  }

  try {
    const response = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers,
      body: delivery.payload,
      redirect: endpoint.bearer_token ? 'error' : 'follow',
      signal: AbortSignal.timeout(getWebhookTimeoutMs()),
    });
    await response.arrayBuffer().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'delivered', attempts = ?, response_status = ?, last_error = NULL,
             delivered_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(attempts, response.status, now, now, id);
      db.prepare('UPDATE webhook_endpoints SET last_success_at = ? WHERE id = ?').run(
        now,
        delivery.endpoint_id
      );
      return {
        delivery_id: id,
        outcome: 'delivered',
        response_status: response.status,
      };
    }
    return fail(`HTTP ${response.status}`, response.status);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), null);
  }
}

export interface ProcessWebhooksOptions {
  now?: number;
  maxItems?: number;
  fetchImpl?: typeof fetch;
}

export interface ProcessWebhooksResult {
  processed: number;
  delivered: number;
  retried: number;
  failed: number;
  attempts: WebhookAttemptResult[];
}

/** Reset deliveries left `delivering` by a crashed process. */
export function recoverStuckWebhookDeliveries(
  now: number = Date.now(),
  olderThanMs: number = 2 * 60 * 1000
): number {
  const result = getDatabase()
    .prepare(
      `UPDATE webhook_deliveries
       SET status = 'pending', next_attempt_at = ?, updated_at = ?
       WHERE status = 'delivering' AND updated_at < ?`
    )
    .run(now, now, now - olderThanMs);
  return Number(result.changes);
}

/** Deliver due webhook deliveries once. */
export async function processDueWebhookDeliveries(
  options: ProcessWebhooksOptions = {}
): Promise<ProcessWebhooksResult> {
  const now = options.now ?? Date.now();
  const due = getDatabase()
    .prepare(
      `SELECT id FROM webhook_deliveries
       WHERE status = 'pending' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT ?`
    )
    .all(now, Math.max(1, Math.min(options.maxItems ?? 20, 100))) as Array<{ id: string }>;
  const result: ProcessWebhooksResult = {
    processed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
    attempts: [],
  };
  for (const row of due) {
    const attempt = await deliverWebhookDelivery(row.id, {
      fetchImpl: options.fetchImpl,
      now,
    });
    result.attempts.push(attempt);
    if (attempt.outcome === 'skipped') continue;
    result.processed += 1;
    if (attempt.outcome === 'delivered') result.delivered += 1;
    else if (attempt.outcome === 'retried') result.retried += 1;
    else result.failed += 1;
  }
  return result;
}

let listenerRegistered = false;

/** Register the app-event listener that queues webhook deliveries. Idempotent. */
export function initWebhooks(): void {
  if (listenerRegistered) return;
  listenerRegistered = true;
  onAppEvent((event) => {
    try {
      enqueueWebhookDeliveries(event);
    } catch (err) {
      logger.error({ err, event_type: event.type }, '[webhooks] Failed to enqueue delivery');
    }
  });
}

export function resetWebhooksForTests(): void {
  listenerRegistered = false;
}

let dispatcherTimer: ReturnType<typeof setInterval> | null = null;
let dispatcherStartupTimer: ReturnType<typeof setTimeout> | null = null;
let dispatcherRunning = false;

export function startWebhookDispatcher(): void {
  initWebhooks();
  if (!isWebhookDispatcherEnabled()) {
    logger.info('[webhooks] WEBHOOKS_ENABLED is off; webhook dispatcher not started');
    return;
  }
  if (dispatcherTimer) return;
  const recovered = recoverStuckWebhookDeliveries();
  if (recovered > 0) {
    logger.warn({ recovered }, '[webhooks] Recovered deliveries left delivering by a previous process');
  }
  const tick = async () => {
    if (dispatcherRunning) return;
    dispatcherRunning = true;
    try {
      const result = await processDueWebhookDeliveries();
      if (result.processed > 0) {
        logger.info(
          { delivered: result.delivered, retried: result.retried, failed: result.failed },
          '[webhooks] dispatch tick'
        );
      }
    } catch (err) {
      logger.error({ err }, '[webhooks] Dispatch tick failed');
    } finally {
      dispatcherRunning = false;
    }
  };
  const intervalMs = getWebhookPollIntervalMs();
  dispatcherTimer = setInterval(() => {
    void tick();
  }, intervalMs);
  dispatcherTimer.unref?.();
  dispatcherStartupTimer = setTimeout(() => {
    void tick();
  }, 2_000);
  dispatcherStartupTimer.unref?.();
  logger.info({ interval_ms: intervalMs }, '[webhooks] Dispatcher started');
}

export function stopWebhookDispatcher(): void {
  if (dispatcherTimer) {
    clearInterval(dispatcherTimer);
    dispatcherTimer = null;
  }
  if (dispatcherStartupTimer) {
    clearTimeout(dispatcherStartupTimer);
    dispatcherStartupTimer = null;
  }
}
