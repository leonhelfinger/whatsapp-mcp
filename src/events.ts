import crypto from 'node:crypto';
import { profileEvents } from './profiles/service.js';

export const APP_EVENT_TYPES = [
  'message.received',
  'message.sent',
  'profile.updated',
  'account.updated',
  'draft.created',
  'draft.updated',
  'draft.approved',
  'draft.sent',
  'draft.rejected',
  'draft.cancelled',
  'draft.failed',
  'outbox.queued',
  'outbox.sent',
  'outbox.failed',
  'reminder.due',
  'reminder.satisfied',
  'task.created',
  'task.updated',
  'task.completed',
  'task.deleted',
  'automation.triggered',
] as const;

export type AppEventType = (typeof APP_EVENT_TYPES)[number];

export interface AppEvent {
  id: string;
  type: AppEventType;
  timestamp: number;
  account_id: string | null;
  chat_jid: string | null;
  data: Record<string, unknown>;
}

export interface EmitAppEventInput {
  account_id?: string | null;
  chat_jid?: string | null;
  data?: Record<string, unknown>;
}

type AppEventListener = (event: AppEvent) => void;

const listeners = new Set<AppEventListener>();

/** Subscribe to application events. Returns an unsubscribe function. */
export function onAppEvent(listener: AppEventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Emit an application event to push subscriptions and webhook dispatchers.
 * Listener failures are isolated so a broken integration never breaks the
 * outbound flow that emitted the event.
 */
export function emitAppEvent(type: AppEventType, input: EmitAppEventInput = {}): AppEvent {
  const event: AppEvent = {
    id: `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    type,
    timestamp: Date.now(),
    account_id: input.account_id ?? null,
    chat_jid: input.chat_jid ?? null,
    data: input.data ?? {},
  };
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // Never let a listener break the producer.
    }
  }
  return event;
}

let bridgeInitialized = false;

/**
 * Bridge the existing profileEvents bus (messages, profiles, accounts, drafts)
 * into application events. Idempotent; called at server startup and by tests.
 */
export function initEventBridge(): void {
  if (bridgeInitialized) return;
  bridgeInitialized = true;

  profileEvents.on('message', (payload: Record<string, unknown>) => {
    const fromMe = Boolean(payload.from_me);
    const accountId =
      typeof payload.account_id === 'string' && payload.account_id.trim()
        ? payload.account_id
        : null;
    emitAppEvent(fromMe ? 'message.sent' : 'message.received', {
      account_id: accountId,
      chat_jid: typeof payload.chat_jid === 'string' ? payload.chat_jid : null,
      data: {
        account_id: accountId,
        message_id: payload.id ?? null,
        sender_jid: payload.sender_jid ?? null,
        sender_name: payload.sender_name ?? null,
        text: payload.text ?? null,
        timestamp: payload.timestamp ?? null,
        from_me: fromMe,
        is_group: Boolean(payload.is_group),
        has_media: Boolean(payload.has_media),
      },
    });
  });

  profileEvents.on('profile_updated', (payload: Record<string, unknown>) => {
    emitAppEvent('profile.updated', {
      account_id: typeof payload.account_id === 'string' ? payload.account_id : null,
      chat_jid: typeof payload.jid === 'string' ? payload.jid : null,
      data: payload,
    });
  });

  profileEvents.on('account_updated', (payload: Record<string, unknown>) => {
    emitAppEvent('account.updated', {
      account_id: typeof payload.accountId === 'string' ? payload.accountId : null,
      data: payload,
    });
  });

  profileEvents.on('draft_updated', (payload: Record<string, unknown>) => {
    const action = typeof payload.action === 'string' ? payload.action : '';
    const actionToType: Record<string, AppEventType> = {
      created: 'draft.created',
      approved: 'draft.approved',
      rejected: 'draft.rejected',
      cancelled: 'draft.cancelled',
      sent: 'draft.sent',
      failed: 'draft.failed',
    };
    const type = actionToType[action] ?? 'draft.updated';
    emitAppEvent(type, {
      account_id: typeof payload.account_id === 'string' ? payload.account_id : null,
      chat_jid:
        typeof payload.recipient_jid === 'string' ? payload.recipient_jid : null,
      data: payload,
    });
  });
}

/** For tests: forget that the bridge was initialized. */
export function resetEventBridgeForTests(): void {
  bridgeInitialized = false;
}

/** Match an event type against filters with exact names or prefix wildcards (`message.*`) and `*`. */
export function eventMatchesFilter(type: string, filters: readonly string[]): boolean {
  if (!filters || filters.length === 0) return true;
  for (const filter of filters) {
    if (filter === '*' || filter === type) return true;
    if (filter.endsWith('.*')) {
      const prefix = filter.slice(0, -1); // keep the dot
      if (type.startsWith(prefix)) return true;
    }
  }
  return false;
}

/** Validate and normalize an event filter list (used by webhooks and push subscriptions). */
export function normalizeEventFilters(filters: unknown, fallback: string[] = ['*']): string[] {
  if (!Array.isArray(filters) || filters.length === 0) return fallback;
  const known = new Set<string>(APP_EVENT_TYPES);
  const output: string[] = [];
  for (const raw of filters) {
    if (typeof raw !== 'string') continue;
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
      }
    }
  }
  return output.length > 0 ? output : fallback;
}
