import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizePhoneNumber } from '../../db/index.js';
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
} from '../../tasks.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const TASK_STATUS_FILTERS = [
  'open',
  'done',
  'cancelled',
  'active',
  'overdue',
  'completed',
  'all',
] as const;

function resolveTaskChat(chat: string, accountId: string): { jid: string } {
  const resolved = normalizePhoneNumber(chat.trim(), accountId);
  if (!resolved.jid.includes('@')) {
    throw new Error(
      `Could not resolve "${chat}" to a WhatsApp contact, group, phone number, or JID.`
    );
  }
  return { jid: resolved.jid };
}

function parseTaskDue(
  dueAt: string | number | null | undefined,
  inMinutes: number | undefined,
  now: number
): number | null | undefined {
  if (dueAt === undefined && inMinutes === undefined) return undefined;
  if (dueAt === null) return null;
  if (inMinutes !== undefined) {
    if (dueAt !== undefined) throw new Error('Pass only one of due_at or in_minutes.');
    if (!Number.isFinite(inMinutes) || inMinutes <= 0) {
      throw new Error('in_minutes must be a positive number.');
    }
    return now + Math.round(inMinutes * 60_000);
  }
  if (dueAt !== undefined) {
    if (typeof dueAt === 'number') {
      return dueAt < 1e12 ? dueAt * 1000 : dueAt;
    }
    const parsed = Date.parse(dueAt);
    if (!Number.isFinite(parsed)) {
      throw new Error('due_at must be an ISO date/time or Unix timestamp (seconds or milliseconds).');
    }
    return parsed;
  }
  return undefined;
}

export function registerTaskTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'create_task',
    'Creates a thread-level task attached to a WhatsApp chat (multiple tasks per chat, optional due date and assignee). The older single chat_workflow.task field remains for quick notes; use list_tasks/get_inbox to review open and overdue tasks.',
    {
      chat: z.string().describe('Contact name, group title, phone number, or WhatsApp JID'),
      title: z.string().describe('Task title'),
      notes: z.string().optional().describe('Optional details'),
      due_at: z
        .union([z.string(), z.number()])
        .optional()
        .describe('Optional due time: ISO date/time or Unix timestamp (seconds or milliseconds)'),
      in_minutes: z
        .number()
        .optional()
        .describe('Alternative to due_at: due this many minutes from now'),
      assigned_to: z.string().optional().describe('Optional assignee label (person or agent name)'),
      account: ctx.accountParam,
    },
    async ({ chat, title, notes, due_at, in_minutes, assigned_to, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') {
          throw new Error('create_task needs a specific account, not "all".');
        }
        const now = Date.now();
        const due = parseTaskDue(due_at, in_minutes, now);
        const resolved = resolveTaskChat(chat, acctId);
        const task = createTask({
          accountId: acctId,
          chatJid: resolved.jid,
          chatName: chat,
          title,
          notes: notes ?? null,
          dueAt: due ?? null,
          assignedTo: assigned_to ?? null,
          createdBy: ctx.authLabel,
          now,
        });
        return jsonToolResult({
          status: 'created',
          task: summarizeTask(task),
        });
      } catch (err) {
        return errorToolResult('Error creating task', err);
      }
    }
  );

  server.tool(
    'list_tasks',
    'Lists thread tasks with filters (chat, status, account), open/overdue first. Status "active" = open, "completed" = done.',
    {
      chat: z
        .string()
        .optional()
        .describe('Optional chat filter: contact name, group title, phone number, or JID'),
      status: z
        .enum(TASK_STATUS_FILTERS)
        .optional()
        .default('active')
        .describe('open, done, cancelled, active (open), overdue (open and past due), completed (done), all (default: active)'),
      limit: z.number().int().min(1).max(100).optional().default(50),
      account: ctx.accountParam,
    },
    async ({ chat, status, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const accountFilter = acctId === 'all' ? undefined : acctId;
        const now = Date.now();
        let chatJid: string | undefined;
        if (chat && chat.trim()) {
          chatJid = resolveTaskChat(chat, acctId === 'all' ? 'default' : acctId).jid;
        }
        const tasks = listTasks({
          accountId: accountFilter,
          chatJid,
          status: status as TaskStatus | 'all' | 'active' | 'overdue' | 'completed',
          limit: limit || 50,
          now,
        });
        return jsonToolResult({
          count: tasks.length,
          status_filter: status,
          counts: {
            ...countTasksByStatus(accountFilter),
            open_total: countOpenTasks(accountFilter, now),
            overdue: countOverdueTasks(accountFilter, now),
          },
          tasks: tasks.map((task) => ({
            ...summarizeTask(task),
            overdue: task.status === 'open' && task.due_at !== null && task.due_at < now,
          })),
        });
      } catch (err) {
        return errorToolResult('Error listing tasks', err);
      }
    }
  );

  server.tool(
    'update_task',
    'Updates a thread task: title, notes, due date (null clears), assignee or status.',
    {
      task_id: z.string().describe('Task id from create_task/list_tasks'),
      title: z.string().optional(),
      notes: z.union([z.string(), z.null()]).optional(),
      due_at: z
        .union([z.string(), z.number(), z.null()])
        .optional()
        .describe('ISO date/time or Unix timestamp; null clears the due date'),
      in_minutes: z
        .number()
        .optional()
        .describe('Alternative to due_at: set due this many minutes from now'),
      assigned_to: z.union([z.string(), z.null()]).optional(),
      status: z.enum(['open', 'done', 'cancelled']).optional(),
    },
    async ({ task_id, title, notes, due_at, in_minutes, assigned_to, status }) => {
      try {
        const now = Date.now();
        const due = parseTaskDue(due_at, in_minutes, now);
        const task = updateTask(task_id, {
          ...(title !== undefined ? { title } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(due !== undefined ? { dueAt: due } : {}),
          ...(assigned_to !== undefined ? { assignedTo: assigned_to } : {}),
          ...(status !== undefined ? { status } : {}),
          now,
        });
        return jsonToolResult({ status: 'updated', task: summarizeTask(task) });
      } catch (err) {
        return errorToolResult('Error updating task', err);
      }
    }
  );

  server.tool(
    'complete_task',
    'Marks a thread task as done.',
    {
      task_id: z.string().describe('Task id to complete'),
    },
    async ({ task_id }) => {
      try {
        const task = completeTask(task_id);
        return jsonToolResult({ status: 'done', task: summarizeTask(task) });
      } catch (err) {
        return errorToolResult('Error completing task', err);
      }
    }
  );

  server.tool(
    'delete_task',
    'Deletes a thread task.',
    {
      task_id: z.string().describe('Task id to delete'),
    },
    async ({ task_id }) => {
      try {
        const deleted = deleteTask(task_id);
        if (!deleted) throw new Error(`Task "${task_id}" was not found.`);
        return jsonToolResult({ status: 'deleted', task_id });
      } catch (err) {
        return errorToolResult('Error deleting task', err);
      }
    }
  );
}
