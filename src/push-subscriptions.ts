import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { eventMatchesFilter, onAppEvent, type AppEvent } from './events.js';
import { logger } from './logger.js';

export interface PushSubscription {
  server: McpServer;
  events: string[];
  accountId: string | null;
  chatJid: string | null;
  label: string;
  subscribedAt: number;
}

export interface SubscribeServerInput {
  events: string[];
  accountId?: string | null;
  chatJid?: string | null;
  label: string;
}

const subscribers = new Map<McpServer, PushSubscription>();
let listenerRegistered = false;

export function initPushSubscriptions(): void {
  if (listenerRegistered) return;
  listenerRegistered = true;
  onAppEvent((event) => {
    // Fire-and-forget: listener errors are isolated by emitAppEvent; sending to
    // one slow client must not block other listeners (webhooks, etc.).
    void dispatchEventToSubscribers(event);
  });
}

function matchesSubscription(subscription: PushSubscription, event: AppEvent): boolean {
  if (!eventMatchesFilter(event.type, subscription.events)) return false;
  if (subscription.accountId && event.account_id !== subscription.accountId) return false;
  if (subscription.chatJid) {
    const eventChat =
      event.chat_jid ??
      (typeof event.data.chat_jid === 'string' ? event.data.chat_jid : null) ??
      (typeof event.data.recipient_jid === 'string' ? event.data.recipient_jid : null);
    if (eventChat !== subscription.chatJid) return false;
  }
  return true;
}

/**
 * Deliver an application event to every matching MCP session as a standard
 * `notifications/message` logging notification (logger: whatsapp-mcp, data.event:
 * whatsapp_event). Returns the number of sessions notified.
 */
export async function dispatchEventToSubscribers(event: AppEvent): Promise<number> {
  let sent = 0;
  for (const [server, subscription] of [...subscribers]) {
    if (!matchesSubscription(subscription, event)) continue;
    try {
      if (!server.isConnected()) throw new Error('MCP server is not connected');
      await server.sendLoggingMessage({
        level: 'info',
        logger: 'whatsapp-mcp',
        data: {
          event: 'whatsapp_event',
          id: event.id,
          type: event.type,
          timestamp: new Date(event.timestamp).toISOString(),
          account_id: event.account_id,
          chat_jid: event.chat_jid,
          data: event.data,
        },
      });
      sent += 1;
    } catch (err) {
      subscribers.delete(server);
      logger.debug({ err }, '[push] Dropped MCP subscription after failed notification');
    }
  }
  return sent;
}

export function subscribeServer(
  server: McpServer,
  input: SubscribeServerInput
): PushSubscription {
  initPushSubscriptions();
  const isNew = !subscribers.has(server);
  const subscription: PushSubscription = {
    server,
    events: input.events,
    accountId: input.accountId ?? null,
    chatJid: input.chatJid ?? null,
    label: input.label,
    subscribedAt: Date.now(),
  };
  subscribers.set(server, subscription);

  if (isNew) {
    // Clean up when the transport/session closes. Chain any existing handler.
    const low = server.server as unknown as { onclose?: () => void };
    const previous = low.onclose;
    low.onclose = () => {
      subscribers.delete(server);
      try {
        previous?.();
      } catch {
        // Ignore previous-handler errors.
      }
    };
  }
  return subscription;
}

export function unsubscribeServer(server: McpServer): boolean {
  return subscribers.delete(server);
}

export function getServerSubscription(server: McpServer): PushSubscription | null {
  return subscribers.get(server) ?? null;
}

export function countPushSubscribers(): number {
  return subscribers.size;
}

/** For tests. */
export function resetPushSubscriptionsForTests(): void {
  subscribers.clear();
  listenerRegistered = false;
}
