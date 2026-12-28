import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizePhoneNumber } from '../../db/index.js';
import {
  cancelReminder,
  completeReminder,
  countDueReminders,
  createReminder,
  listReminders,
  summarizeReminder,
  type ReminderCondition,
  type ReminderStatus,
} from '../../reminders.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const REMINDER_STATUSES = [
  'pending',
  'due',
  'active',
  'done',
  'cancelled',
  'satisfied',
  'all',
] as const;
const MAX_REMINDER_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

function parseReminderTime(
  dueAt: string | number | undefined,
  inMinutes: number | undefined,
  now: number
): number {
  if (dueAt !== undefined && inMinutes !== undefined) {
    throw new Error('Pass only one of due_at or in_minutes.');
  }
  if (inMinutes !== undefined) {
    if (!Number.isFinite(inMinutes) || inMinutes <= 0) {
      throw new Error('in_minutes must be a positive number.');
    }
    return now + Math.round(inMinutes * 60_000);
  }
  if (dueAt !== undefined) {
    let ms: number;
    if (typeof dueAt === 'number') {
      ms = dueAt < 1e12 ? dueAt * 1000 : dueAt;
    } else {
      ms = Date.parse(dueAt);
    }
    if (!Number.isFinite(ms)) {
      throw new Error('due_at must be an ISO date/time or a Unix timestamp in seconds or milliseconds.');
    }
    return ms;
  }
  throw new Error('Pass due_at (ISO time or Unix timestamp) or in_minutes.');
}

export function registerReminderTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'create_reminder',
    'Creates a reminder due at a time, optionally scoped to a chat. With if_no_reply: true it fires only if nobody in that chat has replied since the reminder was created; an inbound message marks it satisfied instead. Reminders surface via list_reminders/get_inbox; the server does not send WhatsApp messages for them.',
    {
      message: z.string().describe('What to be reminded about'),
      due_at: z
        .union([z.string(), z.number()])
        .optional()
        .describe('When the reminder is due: ISO date/time or Unix timestamp (seconds or milliseconds)'),
      in_minutes: z
        .number()
        .optional()
        .describe('Alternative to due_at: due this many minutes from now'),
      recipient: z
        .string()
        .optional()
        .describe('Optional chat (contact name, phone number, group title or JID); required with if_no_reply'),
      if_no_reply: z
        .boolean()
        .optional()
        .default(false)
        .describe('Only become due if no inbound reply arrived in the chat since creation'),
      account: ctx.accountParam,
    },
    async ({ message, due_at, in_minutes, recipient, if_no_reply, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') {
          throw new Error('create_reminder needs a specific account, not "all".');
        }
        const now = Date.now();
        const dueAt = parseReminderTime(due_at, in_minutes, now);
        if (dueAt < now + 5_000) {
          throw new Error('Reminder due time must be at least 5 seconds in the future.');
        }
        if (dueAt > now + MAX_REMINDER_AHEAD_MS) {
          throw new Error('Reminder due time is too far in the future (maximum 366 days).');
        }
        const condition: ReminderCondition = if_no_reply ? 'no_reply' : 'time';
        let chatJid: string | null = null;
        if (recipient) {
          const resolved = normalizePhoneNumber(recipient, acctId);
          if (!resolved.jid.includes('@')) {
            throw new Error(
              `Could not resolve "${recipient}" to a WhatsApp contact, group, phone number, or JID.`
            );
          }
          chatJid = resolved.jid;
        } else if (condition === 'no_reply') {
          throw new Error('if_no_reply requires a recipient chat.');
        }
        const reminder = createReminder({
          accountId: acctId,
          chatJid,
          chatName: recipient ?? null,
          message,
          dueAt,
          condition,
          createdBy: ctx.authLabel,
          now,
        });
        return jsonToolResult({
          status: 'created',
          reminder: summarizeReminder(reminder),
          note:
            condition === 'no_reply'
              ? 'This reminder becomes satisfied if an inbound message arrives in that chat; otherwise it becomes due at the scheduled time.'
              : 'This reminder becomes due at the scheduled time; complete or cancel it with complete_reminder / cancel_reminder.',
        });
      } catch (err) {
        return errorToolResult('Error creating reminder', err);
      }
    }
  );

  server.tool(
    'list_reminders',
    'Lists reminders (due and active first) with their status, due time, chat and condition. Use status "active" for pending+due, or "due" for reminders waiting to be handled.',
    {
      status: z
        .enum(REMINDER_STATUSES)
        .optional()
        .default('all')
        .describe('Filter: pending, due, active, done, cancelled, satisfied or all (default: all)'),
      limit: z.number().int().min(1).max(100).optional().default(50),
      account: ctx.accountParam,
    },
    async ({ status, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const accountFilter = acctId === 'all' ? undefined : acctId;
        const reminders = listReminders({
          accountId: accountFilter,
          status: status as ReminderStatus | 'all' | 'active',
          limit: limit || 50,
        });
        return jsonToolResult({
          count: reminders.length,
          status_filter: status,
          due_count: countDueReminders(accountFilter),
          reminders: reminders.map(summarizeReminder),
        });
      } catch (err) {
        return errorToolResult('Error listing reminders', err);
      }
    }
  );

  server.tool(
    'complete_reminder',
    'Marks a reminder as done (handled) so it no longer shows as due.',
    {
      reminder_id: z.string().describe('Reminder id from create_reminder or list_reminders'),
    },
    async ({ reminder_id }) => {
      try {
        const reminder = completeReminder(reminder_id);
        return jsonToolResult({ status: 'done', reminder: summarizeReminder(reminder) });
      } catch (err) {
        return errorToolResult('Error completing reminder', err);
      }
    }
  );

  server.tool(
    'cancel_reminder',
    'Cancels a reminder so it will not become due.',
    {
      reminder_id: z.string().describe('Reminder id from create_reminder or list_reminders'),
    },
    async ({ reminder_id }) => {
      try {
        const reminder = cancelReminder(reminder_id);
        return jsonToolResult({ status: 'cancelled', reminder: summarizeReminder(reminder) });
      } catch (err) {
        return errorToolResult('Error cancelling reminder', err);
      }
    }
  );
}
