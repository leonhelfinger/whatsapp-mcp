import { getDatabase } from './db/index.js';
import { countOutboundDrafts } from './outbound-drafts.js';
import { countOutbox } from './outbound-outbox.js';
import { countDueReminders, refreshReminders } from './reminders.js';
import { listWhatsAppAccountStatuses } from './whatsapp/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AnalyticsOptions {
  days?: number;
  accountId?: string;
  now?: number;
}

export interface HealthSnapshot {
  id: number;
  created_at: number;
  accounts_connected: number;
  accounts_total: number;
  outbox_pending: number;
  outbox_failed: number;
  reminders_due: number;
  drafts_pending: number;
}

export function getHealthSnapshotIntervalMs(): number {
  const parsed = Number.parseInt(process.env.HEALTH_SNAPSHOT_INTERVAL_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 5 * 60 * 1000;
  return Math.max(60_000, Math.min(parsed, 24 * 60 * 60 * 1000));
}

function round1(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(value * 10) / 10;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const position = Math.min(1, Math.max(0, p)) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/** Record one point-in-time health/operational snapshot (kept for 90 days). */
export function recordHealthSnapshot(now: number = Date.now()): HealthSnapshot {
  const accounts = listWhatsAppAccountStatuses();
  const db = getDatabase();
  const snapshot = {
    created_at: now,
    accounts_connected: accounts.filter((account) => account.connected).length,
    accounts_total: accounts.length,
    outbox_pending: countOutbox('pending'),
    outbox_failed: countOutbox('failed'),
    reminders_due: countDueReminders(undefined, now),
    drafts_pending: countOutboundDrafts('pending', undefined, now),
  };
  db.prepare(
    `INSERT INTO health_snapshots
      (created_at, accounts_connected, accounts_total, outbox_pending, outbox_failed, reminders_due, drafts_pending)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    snapshot.created_at,
    snapshot.accounts_connected,
    snapshot.accounts_total,
    snapshot.outbox_pending,
    snapshot.outbox_failed,
    snapshot.reminders_due,
    snapshot.drafts_pending
  );
  db.prepare('DELETE FROM health_snapshots WHERE created_at < ?').run(now - 90 * DAY_MS);
  const row = db
    .prepare('SELECT * FROM health_snapshots ORDER BY created_at DESC, id DESC LIMIT 1')
    .get() as HealthSnapshot;
  return row;
}

/** Record a snapshot only when the configured interval has elapsed. */
export function maybeRecordHealthSnapshot(now: number = Date.now()): boolean {
  const db = getDatabase();
  const last = db
    .prepare('SELECT created_at FROM health_snapshots ORDER BY created_at DESC, id DESC LIMIT 1')
    .get() as { created_at: number } | undefined;
  const interval = getHealthSnapshotIntervalMs();
  if (last && now - last.created_at < interval) return false;
  recordHealthSnapshot(now);
  return true;
}

export function listHealthSnapshots(
  options: { days?: number; now?: number; limit?: number } = {}
): HealthSnapshot[] {
  const now = options.now ?? Date.now();
  const days = Math.max(1, Math.min(options.days ?? 30, 90));
  const limit = Math.max(1, Math.min(options.limit ?? 500, 2000));
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM health_snapshots WHERE created_at >= ? ORDER BY created_at ASC, id ASC LIMIT ?`
    )
    .all(now - days * DAY_MS, limit) as HealthSnapshot[];
  return rows;
}

/**
 * Operational and conversation analytics over a period (UTC day buckets).
 * All queries are read-only; reminder state is refreshed like other reads.
 */
export function getAnalytics(options: AnalyticsOptions = {}) {
  const now = options.now ?? Date.now();
  const days = Math.max(1, Math.min(Math.floor(options.days ?? 30), 365));
  const start = now - days * DAY_MS;
  const accountId =
    options.accountId && options.accountId !== 'all' ? options.accountId : undefined;
  const accountClause = accountId ? ' AND account_id = ?' : '';
  const accountParams: string[] = accountId ? [accountId] : [];
  const db = getDatabase();

  // --- Messages, daily series -------------------------------------------------
  const dailyRows = db
    .prepare(
      `SELECT date(timestamp / 1000, 'unixepoch') AS day,
              SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) AS received,
              SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) AS sent
       FROM messages
       WHERE timestamp >= ?${accountClause}
       GROUP BY day ORDER BY day ASC`
    )
    .all(start, ...accountParams) as Array<{ day: string; received: number; sent: number }>;
  const dailyMap = new Map(dailyRows.map((row) => [row.day, row]));
  const daily: Array<{ date: string; received: number; sent: number }> = [];
  const startDay = Math.floor(start / DAY_MS) * DAY_MS;
  const endDay = Math.floor(now / DAY_MS) * DAY_MS;
  let received = 0;
  let sent = 0;
  for (let day = startDay; day <= endDay; day += DAY_MS) {
    const key = new Date(day).toISOString().slice(0, 10);
    const row = dailyMap.get(key);
    const dayReceived = Number(row?.received ?? 0);
    const daySent = Number(row?.sent ?? 0);
    received += dayReceived;
    sent += daySent;
    daily.push({ date: key, received: dayReceived, sent: daySent });
  }

  // --- First-response times ---------------------------------------------------
  const sequence = db
    .prepare(
      `SELECT account_id, chat_jid, from_me, timestamp
       FROM messages WHERE timestamp >= ?${accountClause}
       ORDER BY account_id, chat_jid, timestamp ASC, id ASC`
    )
    .all(start, ...accountParams) as Array<{
    account_id: string;
    chat_jid: string;
    from_me: number;
    timestamp: number;
  }>;
  const pendingSince = new Map<string, number>();
  const deltas: number[] = [];
  let inboundBursts = 0;
  for (const row of sequence) {
    const key = `${row.account_id}\u0000${row.chat_jid}`;
    if (!row.from_me) {
      if (!pendingSince.has(key)) {
        pendingSince.set(key, row.timestamp);
        inboundBursts += 1;
      }
    } else if (pendingSince.has(key)) {
      const since = pendingSince.get(key)!;
      if (row.timestamp >= since) deltas.push(row.timestamp - since);
      pendingSince.delete(key);
    }
  }
  const responseMinutes = deltas.map((ms) => ms / 60_000).sort((a, b) => a - b);
  const averageMinutes =
    responseMinutes.length > 0
      ? responseMinutes.reduce((sum, value) => sum + value, 0) / responseMinutes.length
      : null;
  const responseTimes = {
    inbound_bursts: inboundBursts,
    answered_bursts: responseMinutes.length,
    response_rate:
      inboundBursts > 0 ? round1((responseMinutes.length / inboundBursts) * 100) : null,
    average_minutes: round1(averageMinutes),
    median_minutes: round1(percentile(responseMinutes, 0.5)),
    p90_minutes: round1(percentile(responseMinutes, 0.9)),
  };

  // --- Chats ------------------------------------------------------------------
  const latest = db
    .prepare(
      `SELECT account_id, chat_jid, from_me, timestamp FROM (
         SELECT account_id, chat_jid, from_me, timestamp,
                ROW_NUMBER() OVER (
                  PARTITION BY account_id, chat_jid ORDER BY timestamp DESC, id DESC
                ) AS rn
         FROM messages
         WHERE 1 = 1${accountClause}
       ) WHERE rn = 1`
    )
    .all(...accountParams) as Array<{
    account_id: string;
    chat_jid: string;
    from_me: number;
    timestamp: number;
  }>;
  const sevenDaysAgo = now - 7 * DAY_MS;
  const thirtyDaysAgo = now - 30 * DAY_MS;
  let awaitingReply = 0;
  let active7d = 0;
  let stale7d = 0;
  let stale30d = 0;
  for (const row of latest) {
    if (!row.from_me) awaitingReply += 1;
    if (row.timestamp >= sevenDaysAgo) active7d += 1;
    else stale7d += 1;
    if (row.timestamp < thirtyDaysAgo) stale30d += 1;
  }
  const unreadRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM messages WHERE from_me = 0 AND is_read = 0${accountClause}`
    )
    .get(...accountParams) as { count: number };
  const chats = {
    total: latest.length,
    active_7d: active7d,
    awaiting_reply: awaitingReply,
    stale_7d: stale7d,
    stale_30d: stale30d,
    unread_messages: unreadRow.count,
  };

  // --- Busiest chats ----------------------------------------------------------
  const busiestChats = db
    .prepare(
      `SELECT m.account_id, m.chat_jid, c.name AS chat_name, COUNT(*) AS total,
              SUM(CASE WHEN m.from_me = 1 THEN 1 ELSE 0 END) AS sent,
              SUM(CASE WHEN m.from_me = 0 THEN 1 ELSE 0 END) AS received,
              MAX(m.timestamp) AS last_active
       FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
       WHERE m.timestamp >= ?${accountId ? ' AND m.account_id = ?' : ''}
       GROUP BY m.account_id, m.chat_jid
       ORDER BY total DESC, last_active DESC LIMIT 5`
    )
    .all(start, ...accountParams) as Array<{
    account_id: string;
    chat_jid: string;
    chat_name: string | null;
    total: number;
    sent: number;
    received: number;
    last_active: number;
  }>;
  const topChats = busiestChats.map((row) => ({
    account_id: row.account_id,
    chat_jid: row.chat_jid,
    chat_name: row.chat_name,
    total: row.total,
    sent: row.sent,
    received: row.received,
    last_active: new Date(row.last_active).toISOString(),
  }));

  // --- Profiles ---------------------------------------------------------------
  const profileRow = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN is_group = 1 THEN 1 ELSE 0 END) AS groups,
              SUM(CASE WHEN needs_ai_refresh = 1 THEN 1 ELSE 0 END) AS needs_ai_refresh,
              SUM(CASE WHEN pending_new_messages > 0 THEN 1 ELSE 0 END) AS with_pending_messages
       FROM contact_profiles WHERE is_hidden = 0`
    )
    .get() as {
    total: number;
    groups: number | null;
    needs_ai_refresh: number | null;
    with_pending_messages: number | null;
  };
  const profiles = {
    total: profileRow.total,
    groups: profileRow.groups ?? 0,
    needs_ai_refresh: profileRow.needs_ai_refresh ?? 0,
    with_pending_messages: profileRow.with_pending_messages ?? 0,
  };

  // --- Outbox, drafts, reminders ---------------------------------------------
  const outbox = {
    pending: countOutbox('pending', accountId),
    sending: countOutbox('sending', accountId),
    sent: countOutbox('sent', accountId),
    failed: countOutbox('failed', accountId),
    cancelled: countOutbox('cancelled', accountId),
  };
  const drafts = {
    pending: countOutboundDrafts('pending', accountId, now),
    approved: countOutboundDrafts('approved', accountId, now),
    failed: countOutboundDrafts('failed', accountId, now),
    sent: countOutboundDrafts('sent', accountId, now),
  };
  refreshReminders(now);
  const reminderRow = db
    .prepare(
      `SELECT SUM(CASE WHEN status = 'due' THEN 1 ELSE 0 END) AS due,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
              SUM(CASE WHEN status = 'satisfied' THEN 1 ELSE 0 END) AS satisfied
       FROM reminders${accountId ? ' WHERE account_id = ?' : ''}`
    )
    .get(...accountParams) as {
    due: number | null;
    pending: number | null;
    done: number | null;
    satisfied: number | null;
  };
  const reminders = {
    due: reminderRow.due ?? 0,
    pending: reminderRow.pending ?? 0,
    done: reminderRow.done ?? 0,
    satisfied: reminderRow.satisfied ?? 0,
  };

  // --- Health history ---------------------------------------------------------
  const history = listHealthSnapshots({ days: Math.min(days, 90), now, limit: 500 }).map(
    (snapshot) => ({
      ...snapshot,
      created_at: new Date(snapshot.created_at).toISOString(),
    })
  );
  const latestHealth = history.length > 0 ? history[history.length - 1] : null;

  // --- Insights ---------------------------------------------------------------
  const insights: string[] = [];
  insights.push(
    `${received + sent} messages in the last ${days} days (${sent} sent, ${received} received).`
  );
  if (responseTimes.answered_bursts > 0) {
    insights.push(
      `Median first reply was ${responseTimes.median_minutes} min across ${responseTimes.answered_bursts} replied conversations (${responseTimes.response_rate}% of inbound bursts).`
    );
  } else if (inboundBursts > 0) {
    insights.push(`${inboundBursts} inbound conversation bursts had no reply in this period.`);
  }
  if (chats.awaiting_reply > 0) {
    insights.push(
      `${chats.awaiting_reply} chat(s) are waiting for a reply; ${chats.stale_30d} chat(s) have been quiet for 30+ days.`
    );
  }
  if (profiles.needs_ai_refresh > 0) {
    insights.push(`${profiles.needs_ai_refresh} profile(s) need an AI refresh.`);
  }
  if (outbox.failed > 0) {
    insights.push(`${outbox.failed} outbox delivery item(s) failed; inspect with list_outbox.`);
  }
  if (reminders.due > 0) {
    insights.push(`${reminders.due} reminder(s) are due; see get_inbox.`);
  }
  if (drafts.pending > 0) {
    insights.push(`${drafts.pending} outbound draft(s) are waiting for approval.`);
  }
  if (latestHealth) {
    insights.push(
      `Latest health snapshot: ${latestHealth.accounts_connected}/${latestHealth.accounts_total} accounts connected.`
    );
  }

  return {
    generated_at: new Date(now).toISOString(),
    period: {
      days,
      start: new Date(start).toISOString(),
      end: new Date(now).toISOString(),
      day_bucket_timezone: 'UTC',
    },
    account_id: accountId ?? 'all',
    messages: {
      total: received + sent,
      received,
      sent,
      daily,
    },
    response_times: responseTimes,
    chats,
    busiest_chats: topChats,
    profiles,
    outbox,
    drafts,
    reminders,
    health: {
      latest: latestHealth,
      history,
    },
    insights,
  };
}
