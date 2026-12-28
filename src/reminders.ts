import crypto from 'node:crypto';
import { getDatabase } from './db/index.js';
import { emitAppEvent } from './events.js';

export type ReminderCondition = 'time' | 'no_reply';
export type ReminderStatus = 'pending' | 'due' | 'done' | 'cancelled' | 'satisfied';

export interface Reminder {
  id: string;
  account_id: string;
  chat_jid: string | null;
  chat_name: string | null;
  message: string;
  due_at: number;
  condition: ReminderCondition;
  baseline_ts: number;
  status: ReminderStatus;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  triggered_at: number | null;
  completed_at: number | null;
}

export interface CreateReminderInput {
  accountId: string;
  chatJid?: string | null;
  chatName?: string | null;
  message: string;
  dueAt: number;
  condition?: ReminderCondition;
  createdBy?: string | null;
  now?: number;
}

function toReminder(row: Reminder): Reminder {
  return {
    ...row,
    condition: row.condition === 'no_reply' ? 'no_reply' : 'time',
  };
}

export function getReminder(id: string): Reminder | null {
  const row = getDatabase().prepare('SELECT * FROM reminders WHERE id = ?').get(id) as
    | Reminder
    | undefined;
  return row ? toReminder(row) : null;
}

function hasInboundReplySince(accountId: string, chatJid: string, sinceTs: number): boolean {
  const row = getDatabase()
    .prepare(
      `SELECT 1 AS hit FROM messages
       WHERE account_id = ? AND chat_jid = ? AND from_me = 0 AND timestamp > ?
       LIMIT 1`
    )
    .get(accountId, chatJid, sinceTs) as { hit: number } | undefined;
  return Boolean(row);
}

/**
 * Advance reminder states:
 * - a pending `no_reply` reminder is `satisfied` as soon as an inbound message
 *   arrives in its chat after the reminder was created;
 * - any remaining pending reminder past its due time becomes `due`.
 */
export function refreshReminders(now: number = Date.now()): {
  satisfied: number;
  due: number;
} {
  const db = getDatabase();
  let satisfied = 0;
  const pendingNoReply = db
    .prepare(
      `SELECT * FROM reminders
       WHERE status = 'pending' AND condition = 'no_reply' AND chat_jid IS NOT NULL`
    )
    .all() as Reminder[];
  for (const reminder of pendingNoReply) {
    if (reminder.chat_jid && hasInboundReplySince(reminder.account_id, reminder.chat_jid, reminder.baseline_ts)) {
      const result = db
        .prepare(
          `UPDATE reminders
           SET status = 'satisfied', completed_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`
        )
        .run(now, now, reminder.id);
      satisfied += Number(result.changes);
      if (Number(result.changes) > 0) {
        emitAppEvent('reminder.satisfied', {
          account_id: reminder.account_id,
          chat_jid: reminder.chat_jid,
          data: {
            reminder_id: reminder.id,
            message: reminder.message,
            condition: reminder.condition,
            due_at: reminder.due_at,
          },
        });
      }
    }
  }
  const dueBefore = db
    .prepare("SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ?")
    .all(now) as Reminder[];
  const dueResult = db
    .prepare(
      `UPDATE reminders
       SET status = 'due', triggered_at = ?, updated_at = ?
       WHERE status = 'pending' AND due_at <= ?`
    )
    .run(now, now, now);
  for (const reminder of dueBefore) {
    emitAppEvent('reminder.due', {
      account_id: reminder.account_id,
      chat_jid: reminder.chat_jid,
      data: {
        reminder_id: reminder.id,
        message: reminder.message,
        condition: reminder.condition,
        due_at: reminder.due_at,
      },
    });
  }
  return { satisfied, due: Number(dueResult.changes) };
}

export function createReminder(input: CreateReminderInput): Reminder {
  const now = input.now ?? Date.now();
  const accountId = input.accountId.trim();
  const message = input.message.trim();
  if (!accountId) throw new Error('account_id is required.');
  if (!message) throw new Error('A reminder needs a non-empty message.');
  if (!Number.isFinite(input.dueAt) || input.dueAt <= now) {
    throw new Error('Reminder due time must be in the future.');
  }
  const condition: ReminderCondition = input.condition === 'no_reply' ? 'no_reply' : 'time';
  if (condition === 'no_reply' && !input.chatJid) {
    throw new Error('A no_reply reminder needs a chat (recipient).');
  }
  const id = `rem_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  getDatabase()
    .prepare(
      `INSERT INTO reminders (
        id, account_id, chat_jid, chat_name, message, due_at, condition, baseline_ts,
        status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .run(
      id,
      accountId,
      input.chatJid ?? null,
      input.chatName ?? null,
      message,
      input.dueAt,
      condition,
      now,
      input.createdBy ?? null,
      now,
      now
    );
  return getReminder(id)!;
}

export interface ListRemindersOptions {
  accountId?: string;
  status?: ReminderStatus | 'all' | 'active';
  limit?: number;
  now?: number;
}

export function listReminders(options: ListRemindersOptions = {}): Reminder[] {
  const now = options.now ?? Date.now();
  refreshReminders(now);
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.accountId && options.accountId !== 'all') {
    clauses.push('account_id = ?');
    params.push(options.accountId);
  }
  if (options.status === 'active') {
    clauses.push("status IN ('pending', 'due')");
  } else if (options.status && options.status !== 'all') {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM reminders ${where}
       ORDER BY CASE status WHEN 'due' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                due_at ASC, created_at DESC
       LIMIT ?`
    )
    .all(...params, limit) as Reminder[];
  return rows.map(toReminder);
}

export function countDueReminders(accountId?: string, now: number = Date.now()): number {
  refreshReminders(now);
  if (accountId && accountId !== 'all') {
    const row = getDatabase()
      .prepare("SELECT COUNT(*) AS count FROM reminders WHERE status = 'due' AND account_id = ?")
      .get(accountId) as { count: number };
    return row.count;
  }
  const row = getDatabase()
    .prepare("SELECT COUNT(*) AS count FROM reminders WHERE status = 'due'")
    .get() as { count: number };
  return row.count;
}

export function completeReminder(id: string, now: number = Date.now()): Reminder {
  const current = getReminder(id);
  if (!current) throw new Error(`Reminder "${id}" was not found.`);
  if (current.status === 'cancelled' || current.status === 'satisfied') {
    throw new Error(`Reminder "${id}" is ${current.status} and cannot be completed.`);
  }
  if (current.status === 'done') return current;
  getDatabase()
    .prepare(
      `UPDATE reminders SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?`
    )
    .run(now, now, id);
  return getReminder(id)!;
}

export function cancelReminder(id: string, now: number = Date.now()): Reminder {
  const current = getReminder(id);
  if (!current) throw new Error(`Reminder "${id}" was not found.`);
  if (current.status === 'done') {
    throw new Error(`Reminder "${id}" is already done.`);
  }
  if (current.status === 'cancelled') return current;
  getDatabase()
    .prepare(
      `UPDATE reminders SET status = 'cancelled', completed_at = ?, updated_at = ? WHERE id = ?`
    )
    .run(now, now, id);
  return getReminder(id)!;
}

export function summarizeReminder(reminder: Reminder) {
  return {
    reminder_id: reminder.id,
    status: reminder.status,
    account_id: reminder.account_id,
    chat_jid: reminder.chat_jid,
    chat_name: reminder.chat_name,
    message: reminder.message,
    due_at: new Date(reminder.due_at).toISOString(),
    condition: reminder.condition,
    created_by: reminder.created_by,
    created_at: new Date(reminder.created_at).toISOString(),
    triggered_at:
      reminder.triggered_at === null ? null : new Date(reminder.triggered_at).toISOString(),
    completed_at:
      reminder.completed_at === null ? null : new Date(reminder.completed_at).toISOString(),
  };
}
