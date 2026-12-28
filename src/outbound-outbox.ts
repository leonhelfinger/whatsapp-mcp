import crypto from 'node:crypto';
import { normalizePhoneNumber } from './db/index.js';
import { getDatabase } from './db/index.js';
import { emitAppEvent } from './events.js';
import { getQuietHoursConfig, nextAllowedSendTime } from './quiet-hours.js';

export type OutboxKind = 'text' | 'media';
export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
export type OutboxReason = 'quiet_hours' | 'retry' | 'scheduled' | 'manual';

export interface OutboxItem {
  id: string;
  account_id: string;
  kind: OutboxKind;
  recipient: string;
  recipient_jid: string | null;
  body: string | null;
  media_type: string | null;
  source: string | null;
  file_name: string | null;
  mimetype: string | null;
  ptt: boolean;
  reply_to_message_id: string | null;
  draft_id: string | null;
  status: OutboxStatus;
  reason: OutboxReason | null;
  scheduled_for: number | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  sent_message_id: string | null;
  sent_account_id: string | null;
}

interface OutboxRow extends Omit<OutboxItem, 'ptt'> {
  ptt: number;
}

function toItem(row: OutboxRow): OutboxItem {
  return { ...row, ptt: Boolean(row.ptt) };
}

export function isOutboxWorkerEnabled(): boolean {
  const raw = (process.env.OUTBOX_ENABLED || '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'disabled'].includes(raw);
}

export function getOutboxPollIntervalMs(): number {
  const parsed = Number.parseInt(process.env.OUTBOX_POLL_INTERVAL_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10_000;
  return Math.max(1_000, Math.min(parsed, 300_000));
}

export function getOutboxRetryBaseMs(): number {
  const parsed = Number.parseInt(process.env.OUTBOX_RETRY_BASE_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 30_000;
  return Math.max(1_000, Math.min(parsed, 3_600_000));
}

export function getOutboxMaxAttempts(): number {
  const parsed = Number.parseInt(process.env.OUTBOX_MAX_ATTEMPTS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 8;
  return Math.max(1, Math.min(parsed, 20));
}

/** Exponential backoff: base, 2x, 4x ... capped at 10 minutes. */
export function outboxBackoffMs(attempts: number): number {
  const base = getOutboxRetryBaseMs();
  return Math.min(10 * 60 * 1000, base * Math.pow(2, Math.max(0, attempts)));
}

/**
 * Permanent failures should not be retried. Everything else (not connected,
 * socket/timeout/network errors) is treated as transient and queued for retry.
 */
export function isPermanentOutboxError(message: string): boolean {
  return /opted out|media_type must|invalid|unsupported|too large|ENOENT|no such file|not found|missing its source|needs non-empty/i.test(
    message
  );
}

export interface EnqueueOutboxInput {
  accountId: string;
  kind: OutboxKind;
  recipient: string;
  recipientJid?: string | null;
  body?: string | null;
  mediaType?: string | null;
  source?: string | null;
  fileName?: string | null;
  mimetype?: string | null;
  ptt?: boolean;
  replyToMessageId?: string | null;
  draftId?: string | null;
  reason?: OutboxReason;
  scheduledFor?: number | null;
  maxAttempts?: number;
  createdBy?: string | null;
  now?: number;
  /** Internal: skip quiet-hours shifting (used only by the worker's own logic). */
  bypassQuietHours?: boolean;
}

export function enqueueOutbox(input: EnqueueOutboxInput): OutboxItem {
  const now = input.now ?? Date.now();
  const accountId = input.accountId.trim();
  const recipient = input.recipient.trim();
  if (!accountId) throw new Error('account_id is required.');
  if (!recipient) throw new Error('recipient is required.');
  if (input.kind === 'text') {
    if (!input.body || !input.body.trim()) {
      throw new Error('A text outbox item needs non-empty text.');
    }
  } else {
    if (!input.mediaType || !['image', 'video', 'audio', 'document'].includes(input.mediaType)) {
      throw new Error('media_type must be one of: image, video, audio, document.');
    }
    if (!input.source || !input.source.trim()) {
      throw new Error('A media outbox item needs a local file path or http(s) URL in source.');
    }
  }

  const recipientJid =
    input.recipientJid ?? normalizePhoneNumber(recipient, accountId).jid;
  const requestedAt = Math.max(now, input.scheduledFor ?? now);
  const quietConfig = getQuietHoursConfig();
  const earliest =
    input.bypassQuietHours === true
      ? requestedAt
      : nextAllowedSendTime(requestedAt, quietConfig);

  const id = `outbox_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const body = input.body ?? '';
  const row = {
    id,
    account_id: accountId,
    kind: input.kind,
    recipient,
    recipient_jid: recipientJid,
    body: input.kind === 'media' ? body || null : body,
    media_type: input.kind === 'media' ? input.mediaType ?? null : null,
    source: input.kind === 'media' ? input.source ?? null : null,
    file_name: input.kind === 'media' ? input.fileName ?? null : null,
    mimetype: input.kind === 'media' ? input.mimetype ?? null : null,
    ptt: input.ptt && input.kind === 'media' ? 1 : 0,
    reply_to_message_id: input.replyToMessageId ?? null,
    draft_id: input.draftId ?? null,
    status: 'pending',
    reason: input.reason ?? 'manual',
    scheduled_for: input.scheduledFor ?? (earliest > now ? earliest : null),
    attempts: 0,
    max_attempts: input.maxAttempts ?? getOutboxMaxAttempts(),
    next_attempt_at: earliest,
    last_error: null,
    created_by: input.createdBy ?? null,
    created_at: now,
    updated_at: now,
  };

  getDatabase()
    .prepare(
      `INSERT INTO outbound_outbox (
        id, account_id, kind, recipient, recipient_jid, body, media_type, source,
        file_name, mimetype, ptt, reply_to_message_id, draft_id, status, reason,
        scheduled_for, attempts, max_attempts, next_attempt_at, last_error,
        created_by, created_at, updated_at
      ) VALUES (
        @id, @account_id, @kind, @recipient, @recipient_jid, @body, @media_type, @source,
        @file_name, @mimetype, @ptt, @reply_to_message_id, @draft_id, @status, @reason,
        @scheduled_for, @attempts, @max_attempts, @next_attempt_at, @last_error,
        @created_by, @created_at, @updated_at
      )`
    )
    .run(row);

  const item = getOutboxItem(id)!;
  emitAppEvent('outbox.queued', {
    account_id: item.account_id,
    chat_jid: item.recipient_jid,
    data: {
      outbox_id: item.id,
      reason: item.reason,
      kind: item.kind,
      scheduled_for: item.scheduled_for,
      next_attempt_at: item.next_attempt_at,
      draft_id: item.draft_id,
    },
  });
  return item;
}

export function getOutboxItem(id: string): OutboxItem | null {
  const row = getDatabase().prepare('SELECT * FROM outbound_outbox WHERE id = ?').get(id) as
    | OutboxRow
    | undefined;
  return row ? toItem(row) : null;
}

export interface ListOutboxOptions {
  accountId?: string;
  status?: OutboxStatus | 'all';
  limit?: number;
}

export function listOutbox(options: ListOutboxOptions = {}): OutboxItem[] {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.accountId && options.accountId !== 'all') {
    clauses.push('account_id = ?');
    params.push(options.accountId);
  }
  if (options.status && options.status !== 'all') {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM outbound_outbox ${where}
       ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'sending' THEN 1 ELSE 2 END,
                COALESCE(next_attempt_at, created_at) ASC, created_at DESC
       LIMIT ?`
    )
    .all(...params, limit) as OutboxRow[];
  return rows.map(toItem);
}

/** Due pending items, oldest due first. */
export function dueOutboxItems(now: number = Date.now(), limit: number = 20): OutboxItem[] {
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM outbound_outbox
       WHERE status = 'pending' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT ?`
    )
    .all(now, Math.max(1, Math.min(limit, 100))) as OutboxRow[];
  return rows.map(toItem);
}

export function countOutbox(
  status?: OutboxStatus,
  accountId?: string
): number {
  const clauses: string[] = [];
  const params: string[] = [];
  if (status) {
    clauses.push('status = ?');
    params.push(status);
  }
  if (accountId && accountId !== 'all') {
    clauses.push('account_id = ?');
    params.push(accountId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const row = getDatabase()
    .prepare(`SELECT COUNT(*) AS count FROM outbound_outbox ${where}`)
    .get(...params) as { count: number };
  return row.count;
}

/** Reset items left in `sending` by a crashed/restarted process. */
export function recoverStuckOutbox(now: number = Date.now(), olderThanMs: number = 2 * 60 * 1000): number {
  const result = getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'pending', next_attempt_at = ?, updated_at = ?
       WHERE status = 'sending' AND updated_at < ?`
    )
    .run(now, now, now - olderThanMs);
  return Number(result.changes);
}

/** Atomically claim a pending item for sending. */
export function claimOutboxItem(id: string, now: number = Date.now()): boolean {
  const result = getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'sending', updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .run(now, id);
  return Number(result.changes) > 0;
}

export function markOutboxSent(
  id: string,
  input: { accountId: string; messageId: string; now?: number }
): OutboxItem {
  const now = input.now ?? Date.now();
  getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'sent', attempts = attempts + 1, sent_at = ?, sent_message_id = ?,
           sent_account_id = ?, last_error = NULL, updated_at = ?
       WHERE id = ?`
    )
    .run(now, input.messageId, input.accountId, now, id);
  return getOutboxItem(id)!;
}

export function rescheduleOutbox(
  id: string,
  nextAttemptAt: number,
  now: number = Date.now()
): OutboxItem {
  getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'pending', next_attempt_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'sending')`
    )
    .run(nextAttemptAt, now, id);
  return getOutboxItem(id)!;
}

export function markOutboxRetry(
  id: string,
  input: { attempts: number; nextAttemptAt: number; error: string; now?: number }
): OutboxItem {
  const now = input.now ?? Date.now();
  getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'pending', attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(input.attempts, input.nextAttemptAt, input.error.slice(0, 1000), now, id);
  return getOutboxItem(id)!;
}

export function markOutboxFailed(
  id: string,
  input: { attempts: number; error: string; now?: number }
): OutboxItem {
  const now = input.now ?? Date.now();
  getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(input.attempts, input.error.slice(0, 1000), now, id);
  return getOutboxItem(id)!;
}

export function cancelOutboxItem(id: string, now: number = Date.now()): OutboxItem {
  const current = getOutboxItem(id);
  if (!current) throw new Error(`Outbox item "${id}" was not found.`);
  if (current.status === 'sent') {
    throw new Error(`Outbox item "${id}" was already sent.`);
  }
  if (current.status === 'sending') {
    throw new Error(`Outbox item "${id}" is being sent right now; try again in a moment.`);
  }
  if (current.status === 'cancelled') return current;
  getDatabase()
    .prepare(`UPDATE outbound_outbox SET status = 'cancelled', updated_at = ? WHERE id = ?`)
    .run(now, id);
  return getOutboxItem(id)!;
}

export function retryOutboxItem(id: string, now: number = Date.now()): OutboxItem {
  const current = getOutboxItem(id);
  if (!current) throw new Error(`Outbox item "${id}" was not found.`);
  if (current.status === 'sent') throw new Error(`Outbox item "${id}" was already sent.`);
  if (current.status === 'pending' || current.status === 'sending') return current;
  const nextAttemptAt = nextAllowedSendTime(now, getQuietHoursConfig());
  getDatabase()
    .prepare(
      `UPDATE outbound_outbox
       SET status = 'pending', attempts = 0, last_error = NULL,
           next_attempt_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(nextAttemptAt, now, id);
  return getOutboxItem(id)!;
}

export function summarizeOutboxItem(item: OutboxItem) {
  return {
    outbox_id: item.id,
    status: item.status,
    reason: item.reason,
    account_id: item.account_id,
    kind: item.kind,
    recipient: item.recipient_jid || item.recipient,
    text: item.kind === 'text' ? item.body : undefined,
    caption: item.kind === 'media' ? item.body : undefined,
    media_type: item.media_type,
    source: item.kind === 'media' ? item.source : undefined,
    file_name: item.file_name,
    reply_to_message_id: item.reply_to_message_id,
    draft_id: item.draft_id,
    attempts: item.attempts,
    max_attempts: item.max_attempts,
    scheduled_for:
      item.scheduled_for === null ? null : new Date(item.scheduled_for).toISOString(),
    next_attempt_at: new Date(item.next_attempt_at).toISOString(),
    last_error: item.last_error,
    created_by: item.created_by,
    created_at: new Date(item.created_at).toISOString(),
    updated_at: new Date(item.updated_at).toISOString(),
    sent_at: item.sent_at === null ? null : new Date(item.sent_at).toISOString(),
    sent_message_id: item.sent_message_id,
  };
}
