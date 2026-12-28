import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { findChat, parseSearchTimestamp } from '../../db/index.js';
import { errorToolResult, jsonToolResult, safeIsoDate, type McpToolContext } from '../formatters.js';
import {
  getInboxWorkflow,
  markChatRead,
  updateChatWorkflow,
  type ChatWorkflow,
  type WorkflowStatus,
} from '../../workflow.js';
import { countDueReminders, listReminders, summarizeReminder } from '../../reminders.js';
import {
  countOpenTasks,
  countOverdueTasks,
  listTasks,
  summarizeTask,
} from '../../tasks.js';

function serializeWorkflow(workflow: ChatWorkflow) {
  return {
    ...workflow,
    snoozed_until: safeIsoDate(workflow.snoozed_until),
    updated_at: safeIsoDate(workflow.updated_at),
  };
}

export function registerWorkflowTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'get_inbox',
    'Returns an actionable inbox: recent chats with unread counts, awaiting-reply state and per-chat workflow fields (pinned, muted, snoozed, task, status).',
    {
      limit: z.number().int().min(1).max(100).optional().default(20),
      only_unread: z.boolean().optional().default(true).describe('Only include chats with unread messages (default: true)'),
      include_muted: z.boolean().optional().default(false).describe('Include muted chats (default: false)'),
      include_snoozed: z.boolean().optional().default(false).describe('Include currently snoozed chats (default: false)'),
      include_done: z.boolean().optional().default(false).describe('Include chats marked done (default: false)'),
      account: ctx.accountParam,
    },
    async ({ limit, only_unread, include_muted, include_snoozed, include_done, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const items = getInboxWorkflow(acctId, {
          limit,
          onlyUnread: only_unread,
          includeMuted: include_muted,
          includeSnoozed: include_snoozed,
          includeDone: include_done,
        });
        const reminderAccount = acctId === 'all' ? undefined : acctId;
        const dueReminders = listReminders({
          accountId: reminderAccount,
          status: 'due',
          limit: 20,
        });
        const openTasks = listTasks({
          accountId: reminderAccount,
          status: 'active',
          limit: 20,
        });
        return jsonToolResult({
          count: items.length,
          due_reminders_count: countDueReminders(reminderAccount),
          due_reminders: dueReminders.map(summarizeReminder),
          open_tasks_count: countOpenTasks(reminderAccount),
          overdue_tasks_count: countOverdueTasks(reminderAccount),
          open_tasks: openTasks.map(summarizeTask),
          inbox: items.map((item) => ({
            ...item,
            last_active_time: safeIsoDate(item.last_active_time),
            workflow: serializeWorkflow(item.workflow),
          })),
        });
      } catch (err) {
        return errorToolResult('Error building inbox', err);
      }
    }
  );

  server.tool(
    'update_chat_workflow',
    'Updates workflow fields for one chat: pin, mute, snooze until a time, task text and open/done status. Only provided fields change.',
    {
      chat: z.string().describe('Contact name, group title, phone number, or WhatsApp chat JID'),
      pinned: z.boolean().optional(),
      muted: z.boolean().optional(),
      snoozed_until: z
        .union([z.string(), z.number(), z.null()])
        .optional()
        .describe('ISO date or Unix ms timestamp until which the chat is hidden; null clears the snooze'),
      task: z.union([z.string(), z.null()]).optional().describe('Next task or follow-up text; null clears it'),
      status: z.enum(['open', 'done']).optional(),
      account: ctx.accountParam,
    },
    async ({ chat, pinned, muted, snoozed_until, task, status, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') throw new Error('update_chat_workflow needs a specific account.');
        const matched = findChat(chat, acctId);
        if (!matched) throw new Error(`Could not resolve "${chat}" to a known conversation.`);
        const patch: {
          pinned?: boolean;
          muted?: boolean;
          snoozed_until?: number | null;
          task?: string | null;
          status?: WorkflowStatus;
        } = {};
        if (pinned !== undefined) patch.pinned = pinned;
        if (muted !== undefined) patch.muted = muted;
        if (task !== undefined) patch.task = task;
        if (status !== undefined) patch.status = status;
        if (snoozed_until === null) patch.snoozed_until = null;
        else if (snoozed_until !== undefined) patch.snoozed_until = parseSearchTimestamp(snoozed_until);

        const workflow = updateChatWorkflow(acctId, matched.jid, patch);
        return jsonToolResult({
          account_id: acctId,
          chat_jid: matched.jid,
          workflow: serializeWorkflow(workflow),
        });
      } catch (err) {
        return errorToolResult('Error updating chat workflow', err);
      }
    }
  );

  server.tool(
    'mark_chat_read',
    'Marks all unread incoming messages in a chat as read in the local database and clears its unread count.',
    {
      chat: z.string().describe('Contact name, group title, phone number, or WhatsApp chat JID'),
      account: ctx.accountParam,
    },
    async ({ chat, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') throw new Error('mark_chat_read needs a specific account.');
        const matched = findChat(chat, acctId);
        if (!matched) throw new Error(`Could not resolve "${chat}" to a known conversation.`);
        const updated = markChatRead(acctId, matched.jid);
        return jsonToolResult({
          account_id: acctId,
          chat_jid: matched.jid,
          messages_marked_read: updated,
        });
      } catch (err) {
        return errorToolResult('Error marking chat read', err);
      }
    }
  );
}
