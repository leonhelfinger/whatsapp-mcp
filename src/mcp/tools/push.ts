import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizePhoneNumber } from '../../db/index.js';
import { APP_EVENT_TYPES } from '../../events.js';
import {
  getServerSubscription,
  subscribeServer,
  unsubscribeServer,
} from '../../push-subscriptions.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const DEFAULT_PUSH_EVENTS = ['message.received'];

function validatePushEvents(events: string[] | undefined): string[] {
  if (!events || events.length === 0) return [...DEFAULT_PUSH_EVENTS];
  const known = new Set<string>(APP_EVENT_TYPES);
  const output: string[] = [];
  for (const raw of events) {
    const value = raw.trim();
    if (!value) continue;
    if (value === '*' || known.has(value)) {
      if (!output.includes(value)) output.push(value);
      continue;
    }
    if (value.endsWith('.*')) {
      const prefix = value.slice(0, -1);
      if ([...known].some((type) => type.startsWith(prefix))) {
        if (!output.includes(value)) output.push(value);
        continue;
      }
    }
    throw new Error(
      `Unknown event "${value}". Available: ${APP_EVENT_TYPES.join(', ')}, or prefix wildcards like "message.*".`
    );
  }
  if (output.length === 0) throw new Error('No valid event names were provided.');
  return output;
}

export function registerPushTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'subscribe_events',
    'Subscribe this MCP session to server-pushed events as standard MCP logging notifications (method notifications/message, logger "whatsapp-mcp", data.event "whatsapp_event"). Use instead of polling wait_for_messages when your client supports notifications. Defaults to message.received; pass event names or wildcards like "message.*", "draft.*" or "*" for everything.',
    {
      events: z
        .array(z.string())
        .optional()
        .describe(
          'Event names or wildcards to push (default: ["message.received"]). Available: message.received, message.sent, draft.created/updated/approved/sent/rejected/cancelled/failed, outbox.queued/sent/failed, reminder.due/satisfied, task.created/updated/completed/deleted, profile.updated, account.updated, automation.triggered'
        ),
      account: z
        .string()
        .optional()
        .describe('Optional account filter (default: primary account; pass "all" for every account)'),
      chat: z
        .string()
        .optional()
        .describe('Optional chat filter: contact name, phone number, group title or JID'),
    },
    async ({ events, account, chat }) => {
      try {
        const filters = validatePushEvents(events);
        const acctId = ctx.resolveAcct(account);
        let chatJid: string | null = null;
        if (chat && chat.trim()) {
          const resolved = normalizePhoneNumber(chat.trim(), acctId === 'all' ? undefined : acctId);
          if (!resolved.jid.includes('@')) {
            throw new Error(`Could not resolve "${chat}" to a WhatsApp contact, group, phone number, or JID.`);
          }
          chatJid = resolved.jid;
        }
        const subscription = subscribeServer(server, {
          events: filters,
          accountId: acctId === 'all' ? null : acctId,
          chatJid,
          label: ctx.authLabel,
        });
        return jsonToolResult({
          status: 'subscribed',
          events: subscription.events,
          account_id: subscription.accountId,
          chat_jid: subscription.chatJid,
          transport: 'MCP notifications/message (server push)',
          logger: 'whatsapp-mcp',
          data_shape: {
            event: 'whatsapp_event',
            id: 'evt_...',
            type: 'message.received',
            timestamp: 'ISO-8601',
            account_id: 'default',
            chat_jid: '...@s.whatsapp.net',
            data: {},
          },
          note:
            'Your MCP client must register a handler for notifications/message. Call unsubscribe_events to stop. Subscriptions live with this MCP session and end when it closes.',
        });
      } catch (err) {
        return errorToolResult('Error subscribing to events', err);
      }
    }
  );

  server.tool(
    'unsubscribe_events',
    'Stops server-pushed events for this MCP session.',
    {},
    async () => {
      try {
        const removed = unsubscribeServer(server);
        return jsonToolResult({
          status: removed ? 'unsubscribed' : 'not_subscribed',
        });
      } catch (err) {
        return errorToolResult('Error unsubscribing from events', err);
      }
    }
  );

  server.tool(
    'get_event_subscription',
    'Returns this MCP session’s current push subscription (events, account and chat filters) and the list of available event types.',
    {},
    async () => {
      try {
        const subscription = getServerSubscription(server);
        return jsonToolResult({
          subscribed: Boolean(subscription),
          events: subscription?.events ?? [],
          account_id: subscription?.accountId ?? null,
          chat_jid: subscription?.chatJid ?? null,
          subscribed_at: subscription
            ? new Date(subscription.subscribedAt).toISOString()
            : null,
          available_event_types: APP_EVENT_TYPES,
        });
      } catch (err) {
        return errorToolResult('Error reading event subscription', err);
      }
    }
  );
}
