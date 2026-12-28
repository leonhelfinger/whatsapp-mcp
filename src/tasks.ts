import crypto from 'node:crypto';
import { getDatabase } from './db/index.js';
import { emitAppEvent } from './events.js';

export type TaskStatus = 'open' | 'done' | 'cancelled';

export interface ChatTask {
  id: string;
  account_id: string;
  chat_jid: string;
  chat_name: string | null;
  title: string;
  notes: string | null;
  due_at: number | null;
  assigned_to: string | null;
  status: TaskStatus;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface ChatTaskRow extends Omit<ChatTask, 'status'> {
  status: string;
}

const TASK_STATUSES: TaskStatus[] = ['open', 'done', 'cancelled'];

function toTask(row: ChatTaskRow): ChatTask {
  return {
    ...row,
    status: TASK_STATUSES.includes(row.status as TaskStatus)
      ? (row.status as TaskStatus)
      : 'open',
  };
}

export interface CreateTaskInput {
  accountId: string;
  chatJid: string;
  chatName?: string | null;
  title: string;
  notes?: string | null;
  dueAt?: number | null;
  assignedTo?: string | null;
  createdBy?: string | null;
  now?: number;
}

export function createTask(input: CreateTaskInput): ChatTask {
  const now = input.now ?? Date.now();
  const accountId = input.accountId.trim();
  const chatJid = input.chatJid.trim();
  const title = input.title.trim();
  if (!accountId) throw new Error('account_id is required.');
  if (!chatJid || !chatJid.includes('@')) {
    throw new Error('A task needs a resolved chat JID.');
  }
  if (!title) throw new Error('A task needs a non-empty title.');
  if (input.dueAt !== null && input.dueAt !== undefined && !Number.isFinite(input.dueAt)) {
    throw new Error('due_at must be a valid timestamp.');
  }
  const id = `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  getDatabase()
    .prepare(
      `INSERT INTO chat_tasks (
        id, account_id, chat_jid, chat_name, title, notes, due_at, assigned_to,
        status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`
    )
    .run(
      id,
      accountId,
      chatJid,
      input.chatName ?? null,
      title,
      input.notes ?? null,
      input.dueAt ?? null,
      input.assignedTo ?? null,
      input.createdBy ?? null,
      now,
      now
    );
  const task = getTask(id)!;
  emitAppEvent('task.created', {
    account_id: task.account_id,
    chat_jid: task.chat_jid,
    data: {
      task_id: task.id,
      title: task.title,
      due_at: task.due_at,
      assigned_to: task.assigned_to,
      status: task.status,
    },
  });
  return task;
}

export function getTask(id: string): ChatTask | null {
  const row = getDatabase().prepare('SELECT * FROM chat_tasks WHERE id = ?').get(id) as
    | ChatTaskRow
    | undefined;
  return row ? toTask(row) : null;
}

export interface ListTasksOptions {
  accountId?: string;
  chatJid?: string;
  status?: TaskStatus | 'all' | 'active' | 'overdue' | 'completed';
  limit?: number;
  now?: number;
}

export function listTasks(options: ListTasksOptions = {}): ChatTask[] {
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.accountId && options.accountId !== 'all') {
    clauses.push('account_id = ?');
    params.push(options.accountId);
  }
  if (options.chatJid) {
    clauses.push('chat_jid = ?');
    params.push(options.chatJid);
  }
  if (options.status === 'active') {
    clauses.push("status = 'open'");
  } else if (options.status === 'overdue') {
    clauses.push("status = 'open' AND due_at IS NOT NULL AND due_at < ?");
    params.push(now);
  } else if (options.status === 'completed') {
    clauses.push("status = 'done'");
  } else if (options.status && options.status !== 'all') {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM chat_tasks ${where}
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'done' THEN 1 ELSE 2 END,
                CASE WHEN due_at IS NULL THEN 1 ELSE 0 END,
                due_at ASC, updated_at DESC
       LIMIT ?`
    )
    .all(...params, limit) as ChatTaskRow[];
  return rows.map(toTask);
}

export interface UpdateTaskInput {
  title?: string;
  notes?: string | null;
  dueAt?: number | null;
  assignedTo?: string | null;
  status?: TaskStatus;
  now?: number;
}

export function updateTask(id: string, patch: UpdateTaskInput): ChatTask {
  const current = getTask(id);
  if (!current) throw new Error(`Task "${id}" was not found.`);
  const now = patch.now ?? Date.now();
  const nextTitle = patch.title === undefined ? current.title : patch.title.trim();
  if (!nextTitle) throw new Error('A task needs a non-empty title.');
  const nextNotes = patch.notes === undefined ? current.notes : patch.notes;
  const nextDue = patch.dueAt === undefined ? current.due_at : patch.dueAt;
  if (nextDue !== null && nextDue !== undefined && !Number.isFinite(nextDue)) {
    throw new Error('due_at must be a valid timestamp.');
  }
  const nextAssigned =
    patch.assignedTo === undefined ? current.assigned_to : patch.assignedTo;
  const nextStatus = patch.status ?? current.status;
  if (!TASK_STATUSES.includes(nextStatus)) {
    throw new Error(`Invalid task status: ${nextStatus}`);
  }
  let completedAt = current.completed_at;
  if (nextStatus === 'done' && current.status !== 'done') completedAt = now;
  if (nextStatus !== 'done') completedAt = null;

  getDatabase()
    .prepare(
      `UPDATE chat_tasks
       SET title = ?, notes = ?, due_at = ?, assigned_to = ?, status = ?,
           completed_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      nextTitle,
      nextNotes ?? null,
      nextDue ?? null,
      nextAssigned ?? null,
      nextStatus,
      completedAt,
      now,
      id
    );

  const updated = getTask(id)!;
  emitAppEvent(nextStatus === 'done' && current.status !== 'done' ? 'task.completed' : 'task.updated', {
    account_id: updated.account_id,
    chat_jid: updated.chat_jid,
    data: {
      task_id: updated.id,
      title: updated.title,
      status: updated.status,
      due_at: updated.due_at,
      assigned_to: updated.assigned_to,
      previous_status: current.status,
    },
  });
  return updated;
}

export function completeTask(id: string, now: number = Date.now()): ChatTask {
  const current = getTask(id);
  if (!current) throw new Error(`Task "${id}" was not found.`);
  if (current.status === 'done') return current;
  if (current.status === 'cancelled') {
    throw new Error(`Task "${id}" is cancelled and cannot be completed.`);
  }
  return updateTask(id, { status: 'done', now });
}

export function deleteTask(id: string): boolean {
  const current = getTask(id);
  if (!current) return false;
  getDatabase().prepare('DELETE FROM chat_tasks WHERE id = ?').run(id);
  emitAppEvent('task.deleted', {
    account_id: current.account_id,
    chat_jid: current.chat_jid,
    data: { task_id: current.id, title: current.title, status: current.status },
  });
  return true;
}

export function countOpenTasks(accountId?: string, now: number = Date.now()): number {
  const db = getDatabase();
  if (accountId && accountId !== 'all') {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM chat_tasks WHERE status = 'open' AND account_id = ?")
      .get(accountId) as { count: number };
    return row.count;
  }
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM chat_tasks WHERE status = 'open'")
    .get() as { count: number };
  return row.count;
}

export function countOverdueTasks(accountId?: string, now: number = Date.now()): number {
  const db = getDatabase();
  if (accountId && accountId !== 'all') {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS count FROM chat_tasks WHERE status = 'open' AND due_at IS NOT NULL AND due_at < ? AND account_id = ?"
      )
      .get(now, accountId) as { count: number };
    return row.count;
  }
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM chat_tasks WHERE status = 'open' AND due_at IS NOT NULL AND due_at < ?"
    )
    .get(now) as { count: number };
  return row.count;
}

export function countTasksByStatus(accountId?: string): Record<TaskStatus, number> {
  const rows = getDatabase()
    .prepare(
      accountId && accountId !== 'all'
        ? 'SELECT status, COUNT(*) AS count FROM chat_tasks WHERE account_id = ? GROUP BY status'
        : 'SELECT status, COUNT(*) AS count FROM chat_tasks GROUP BY status'
    )
    .all(...(accountId && accountId !== 'all' ? [accountId] : [])) as Array<{
    status: string;
    count: number;
  }>;
  const counts: Record<TaskStatus, number> = { open: 0, done: 0, cancelled: 0 };
  for (const row of rows) {
    if (TASK_STATUSES.includes(row.status as TaskStatus)) {
      counts[row.status as TaskStatus] = row.count;
    }
  }
  return counts;
}

export function summarizeTask(task: ChatTask) {
  return {
    task_id: task.id,
    status: task.status,
    account_id: task.account_id,
    chat_jid: task.chat_jid,
    chat_name: task.chat_name,
    title: task.title,
    notes: task.notes,
    due_at: task.due_at === null ? null : new Date(task.due_at).toISOString(),
    assigned_to: task.assigned_to,
    created_by: task.created_by,
    created_at: new Date(task.created_at).toISOString(),
    updated_at: new Date(task.updated_at).toISOString(),
    completed_at:
      task.completed_at === null ? null : new Date(task.completed_at).toISOString(),
    overdue: task.status === 'open' && task.due_at !== null && task.due_at < Date.now(),
  };
}
