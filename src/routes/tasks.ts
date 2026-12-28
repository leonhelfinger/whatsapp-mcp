import express from 'express';
import { normalizePhoneNumber, resolveAccountIdFromDb } from '../db/index.js';
import {
  completeTask,
  countOpenTasks,
  countOverdueTasks,
  countTasksByStatus,
  createTask,
  deleteTask,
  listTasks,
  summarizeTask,
  updateTask,
  type TaskStatus,
} from '../tasks.js';

const STATUS_FILTERS = [
  'open',
  'done',
  'cancelled',
  'active',
  'overdue',
  'completed',
  'all',
] as const;

function actorOf(res: express.Response): string {
  const auth = res.locals.auth as { label?: string } | undefined;
  return auth?.label || 'crm-session';
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusOf(err: unknown): number {
  const message = messageOf(err);
  if (/not found/i.test(message)) return 404;
  if (/non-empty|cancelled and cannot|needs a resolved|invalid task status/i.test(message)) {
    return 409;
  }
  if (/Could not resolve|must be a positive|Pass only one|due_at must|valid timestamp/i.test(message)) {
    return 400;
  }
  return 500;
}

function parseDue(
  dueAt: unknown,
  inMinutes: unknown,
  now: number
): number | null | undefined {
  if (dueAt === undefined && inMinutes === undefined) return undefined;
  if (dueAt === null) return null;
  if (inMinutes !== undefined) {
    if (dueAt !== undefined) throw new Error('Pass only one of due_at or in_minutes.');
    const minutes = Number(inMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw new Error('in_minutes must be a positive number.');
    }
    return now + Math.round(minutes * 60_000);
  }
  if (typeof dueAt === 'number') {
    if (!Number.isFinite(dueAt)) throw new Error('due_at must be a valid timestamp.');
    return dueAt < 1e12 ? dueAt * 1000 : dueAt;
  }
  if (typeof dueAt === 'string') {
    const parsed = Date.parse(dueAt);
    if (!Number.isFinite(parsed)) throw new Error('due_at must be a valid timestamp.');
    return parsed;
  }
  throw new Error('due_at must be an ISO date/time or Unix timestamp.');
}

function accountFrom(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() === 'all') return undefined;
  return resolveAccountIdFromDb(raw.trim());
}

/** Thread-level tasks API (GET read; mutations admin/browser session). */
export function registerTaskRoutes(app: express.Express): void {
  app.get('/api/tasks', (req, res) => {
    try {
      const rawStatus =
        typeof req.query.status === 'string' && req.query.status.trim()
          ? req.query.status.trim()
          : 'active';
      if (!STATUS_FILTERS.includes(rawStatus as (typeof STATUS_FILTERS)[number])) {
        res.status(400).json({ error: `Invalid task status filter: ${rawStatus}` });
        return;
      }
      const accountId = accountFrom(req.query.account_id);
      let chatJid: string | undefined;
      if (typeof req.query.chat === 'string' && req.query.chat.trim()) {
        const resolved = normalizePhoneNumber(req.query.chat.trim(), accountId || 'default');
        if (!resolved.jid.includes('@')) {
          res.status(400).json({ error: `Could not resolve chat "${req.query.chat}".` });
          return;
        }
        chatJid = resolved.jid;
      }
      const limitRaw = Number(req.query.limit || 50);
      const now = Date.now();
      const tasks = listTasks({
        accountId,
        chatJid,
        status: rawStatus as TaskStatus | 'all' | 'active' | 'overdue' | 'completed',
        limit: Number.isFinite(limitRaw) ? limitRaw : 50,
        now,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        count: tasks.length,
        status_filter: rawStatus,
        counts: {
          ...countTasksByStatus(accountId),
          open_total: countOpenTasks(accountId, now),
          overdue: countOverdueTasks(accountId, now),
        },
        tasks: tasks.map((task) => ({
          ...summarizeTask(task),
          overdue: task.status === 'open' && task.due_at !== null && task.due_at < now,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: messageOf(err) });
    }
  });

  app.post('/api/tasks', express.json({ limit: '64kb' }), (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const chat = typeof body.chat === 'string' ? body.chat.trim() : '';
      if (!chat) {
        res.status(400).json({ error: 'chat is required.' });
        return;
      }
      const accountId = accountFrom(body.account_id ?? body.account) ?? resolveAccountIdFromDb();
      const resolved = normalizePhoneNumber(chat, accountId);
      if (!resolved.jid.includes('@')) {
        res.status(400).json({ error: `Could not resolve chat "${chat}".` });
        return;
      }
      const now = Date.now();
      const due = parseDue(body.due_at, body.in_minutes, now);
      const task = createTask({
        accountId,
        chatJid: resolved.jid,
        chatName: chat,
        title: typeof body.title === 'string' ? body.title : '',
        notes: typeof body.notes === 'string' ? body.notes : null,
        dueAt: due ?? null,
        assignedTo: typeof body.assigned_to === 'string' ? body.assigned_to : null,
        createdBy: actorOf(res),
        now,
      });
      res.status(201).json({ status: 'created', task: summarizeTask(task) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });

  app.patch('/api/tasks/:id', express.json({ limit: '64kb' }), (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const now = Date.now();
      const due = parseDue(body.due_at, body.in_minutes, now);
      const task = updateTask(req.params.id, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(body.notes !== undefined
          ? { notes: typeof body.notes === 'string' ? body.notes : null }
          : {}),
        ...(due !== undefined ? { dueAt: due } : {}),
        ...(body.assigned_to !== undefined
          ? { assignedTo: typeof body.assigned_to === 'string' ? body.assigned_to : null }
          : {}),
        ...(body.status === 'open' || body.status === 'done' || body.status === 'cancelled'
          ? { status: body.status }
          : {}),
        now,
      });
      res.json({ status: 'updated', task: summarizeTask(task) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });

  app.post('/api/tasks/:id/complete', (req, res) => {
    try {
      const task = completeTask(req.params.id);
      res.json({ status: 'done', task: summarizeTask(task) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });

  app.delete('/api/tasks/:id', (req, res) => {
    try {
      const deleted = deleteTask(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: 'Task not found' });
        return;
      }
      res.json({ status: 'deleted', task_id: req.params.id });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });
}
