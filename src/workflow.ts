import { getDatabase, listRecentChats } from './db/index.js';
import type { ChatSummary } from './types.js';

export type WorkflowStatus = 'open' | 'done';

export interface ChatWorkflow {
  account_id: string;
  chat_jid: string;
  pinned: boolean;
  muted: boolean;
  snoozed_until: number | null;
  task: string | null;
  status: WorkflowStatus;
  updated_at: number;
}

interface ChatWorkflowRow {
  account_id: string;
  chat_jid: string;
  pinned: number;
  muted: number;
  snoozed_until: number | null;
  task: string | null;
  status: string;
  updated_at: number;
}

function toChatWorkflow(row: ChatWorkflowRow): ChatWorkflow {
  return {
    ...row,
    pinned: Boolean(row.pinned),
    muted: Boolean(row.muted),
    status: row.status === 'done' ? 'done' : 'open',
  };
}

export function getChatWorkflow(accountId: string, chatJid: string): ChatWorkflow {
  const row = getDatabase()
    .prepare('SELECT * FROM chat_workflow WHERE account_id = ? AND chat_jid = ?')
    .get(accountId, chatJid) as ChatWorkflowRow | undefined;
  if (row) return toChatWorkflow(row);
  return {
    account_id: accountId,
    chat_jid: chatJid,
    pinned: false,
    muted: false,
    snoozed_until: null,
    task: null,
    status: 'open',
    updated_at: 0,
  };
}

export interface ChatWorkflowPatch {
  pinned?: boolean;
  muted?: boolean;
  snoozed_until?: number | null;
  task?: string | null;
  status?: WorkflowStatus;
}

export function updateChatWorkflow(
  accountId: string,
  chatJid: string,
  patch: ChatWorkflowPatch
): ChatWorkflow {
  const current = getChatWorkflow(accountId, chatJid);
  const next = {
    pinned: patch.pinned ?? current.pinned,
    muted: patch.muted ?? current.muted,
    snoozed_until:
      patch.snoozed_until === undefined ? current.snoozed_until : patch.snoozed_until,
    task: patch.task === undefined ? current.task : patch.task,
    status: patch.status ?? current.status,
  };
  const now = Date.now();
  getDatabase()
    .prepare(
      `INSERT INTO chat_workflow
        (account_id, chat_jid, pinned, muted, snoozed_until, task, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, chat_jid) DO UPDATE SET
         pinned = excluded.pinned,
         muted = excluded.muted,
         snoozed_until = excluded.snoozed_until,
         task = excluded.task,
         status = excluded.status,
         updated_at = excluded.updated_at`
    )
    .run(
      accountId,
      chatJid,
      next.pinned ? 1 : 0,
      next.muted ? 1 : 0,
      next.snoozed_until,
      next.task,
      next.status,
      now
    );
  return {
    account_id: accountId,
    chat_jid: chatJid,
    ...next,
    updated_at: now,
  };
}

export interface InboxWorkflowOptions {
  limit?: number;
  onlyUnread?: boolean;
  includeMuted?: boolean;
  includeSnoozed?: boolean;
  includeDone?: boolean;
}

export interface InboxWorkflowItem {
  account_id: string;
  chat_jid: string;
  name: string | null;
  phone_number: string | null;
  is_group: boolean;
  last_message_text: string | null;
  last_active_time: number | null;
  unread_count: number;
  awaiting_reply: boolean;
  workflow: ChatWorkflow;
  suggested_next_action: 'reply' | 'task' | 'none';
}

export function getInboxWorkflow(
  accountId: string,
  options: InboxWorkflowOptions = {}
): InboxWorkflowItem[] {
  const db = getDatabase();
  const limit = Math.max(1, Math.min(options.limit ?? 30, 200));
  const chats = listRecentChats(500, accountId) as Array<
    ChatSummary & { is_group: boolean }
  >;
  const latestDirection = db.prepare(
    `SELECT from_me FROM messages
     WHERE account_id = ? AND chat_jid = ?
     ORDER BY timestamp DESC, id DESC LIMIT 1`
  );
  const now = Date.now();
  const items: InboxWorkflowItem[] = [];

  for (const chat of chats) {
    const acct = chat.account_id || 'default';
    const workflow = getChatWorkflow(acct, chat.jid);
    const last = latestDirection.get(acct, chat.jid) as { from_me: number } | undefined;
    const awaitingReply = Boolean(last && !last.from_me);
    if (!options.includeDone && workflow.status === 'done') continue;
    if (!options.includeMuted && workflow.muted) continue;
    if (
      !options.includeSnoozed &&
      workflow.snoozed_until !== null &&
      workflow.snoozed_until > now
    ) {
      continue;
    }
    if (options.onlyUnread && chat.unread_count === 0) continue;
    items.push({
      account_id: acct,
      chat_jid: chat.jid,
      name: chat.name,
      phone_number: chat.phone_number,
      is_group: chat.is_group,
      last_message_text: chat.last_message_text,
      last_active_time: chat.last_active_time,
      unread_count: chat.unread_count,
      awaiting_reply: awaitingReply,
      workflow,
      suggested_next_action: awaitingReply ? 'reply' : workflow.task ? 'task' : 'none',
    });
  }

  items.sort((a, b) => {
    if (a.workflow.pinned !== b.workflow.pinned) return a.workflow.pinned ? -1 : 1;
    return (b.last_active_time || 0) - (a.last_active_time || 0);
  });
  return items.slice(0, limit);
}

export function markChatRead(accountId: string, chatJid: string): number {
  const db = getDatabase();
  const result = db
    .prepare(
      `UPDATE messages SET is_read = 1
       WHERE account_id = ? AND chat_jid = ? AND from_me = 0 AND is_read = 0`
    )
    .run(accountId, chatJid);
  db.prepare(
    'UPDATE chats SET unread_count = 0 WHERE account_id = ? AND jid = ?'
  ).run(accountId, chatJid);
  return Number(result.changes);
}
