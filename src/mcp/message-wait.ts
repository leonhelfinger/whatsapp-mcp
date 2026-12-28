import { getMessageById, getMessagesAfterCursor, type MessageCursor } from '../db/index.js';
import { profileEvents } from '../profiles/index.js';
import type { ChatMessage } from '../types.js';

interface LiveMessagePayload {
  id: string;
  account_id: string;
  chat_jid: string;
  sender_jid: string;
  sender_name: string | null;
  text: string;
  timestamp: number;
  from_me: boolean;
}

export interface WaitForMessagesOptions {
  accountId: string;
  chatJid?: string;
  includeFromMe?: boolean;
  cursor?: string;
  timeoutMs: number;
  limit: number;
}

export interface WaitForMessagesResult {
  messages: ChatMessage[];
  cursor: string;
  timed_out: boolean;
  waited_ms: number;
}

export function encodeMessageCursor(cursor: MessageCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.timestamp, i: cursor.id }), 'utf8').toString(
    'base64url'
  );
}

export function decodeMessageCursor(value: string): MessageCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      t?: unknown;
      i?: unknown;
    };
    if (typeof parsed.t !== 'number' || !Number.isFinite(parsed.t) || typeof parsed.i !== 'string') {
      throw new Error('invalid cursor fields');
    }
    return { timestamp: parsed.t, id: parsed.i };
  } catch {
    throw new Error(
      'Invalid message cursor. Pass the cursor returned by a previous wait_for_messages call.'
    );
  }
}

function afterCursor(timestamp: number, id: string, cursor: MessageCursor): boolean {
  return timestamp > cursor.timestamp || (timestamp === cursor.timestamp && id > cursor.id);
}

function sortMessages(messages: ChatMessage[]): ChatMessage[] {
  return [...messages].sort(
    (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id)
  );
}

function messageFromPayload(payload: LiveMessagePayload): ChatMessage {
  const stored = getMessageById(payload.id, payload.account_id);
  if (stored) return stored;
  return {
    id: payload.id,
    account_id: payload.account_id,
    chat_jid: payload.chat_jid,
    sender_jid: payload.sender_jid,
    sender_name: payload.sender_name,
    phone_number: null,
    text: payload.text,
    timestamp: payload.timestamp,
    from_me: payload.from_me ? 1 : 0,
    is_read: 0,
    raw_json: null,
  };
}

/**
 * Long-poll for newly stored messages.
 *
 * The cursor is an opaque (timestamp, id) token. If it is supplied, any
 * backlog already in the database is returned before waiting. The event
 * listener is registered before the backlog read so no message can slip
 * through the gap between calls.
 */
export function waitForMessages(options: WaitForMessagesOptions): Promise<WaitForMessagesResult> {
  const startedAt = Date.now();
  const cursor = options.cursor
    ? decodeMessageCursor(options.cursor)
    : { timestamp: startedAt, id: '' };
  const includeFromMe = Boolean(options.includeFromMe);
  const limit = Math.max(1, Math.min(options.limit, 100));

  const matches = (payload: LiveMessagePayload): boolean => {
    if (options.accountId !== 'all' && payload.account_id !== options.accountId) return false;
    if (options.chatJid && payload.chat_jid !== options.chatJid) return false;
    if (!includeFromMe && payload.from_me) return false;
    return afterCursor(payload.timestamp, payload.id, cursor);
  };

  return new Promise((resolve, reject) => {
    const collected: ChatMessage[] = [];
    const seen = new Set<string>();
    let finished = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (timedOut: boolean): void => {
      if (finished) return;
      finished = true;
      profileEvents.off('message', onMessage);
      if (timer) clearTimeout(timer);
      const messages = sortMessages(collected);
      const last = messages[messages.length - 1];
      const nextCursor = last
        ? { timestamp: last.timestamp, id: last.id }
        : cursor;
      resolve({
        messages,
        cursor: encodeMessageCursor(nextCursor),
        timed_out: timedOut,
        waited_ms: Date.now() - startedAt,
      });
    };

    const add = (message: ChatMessage): void => {
      const key = `${message.account_id || 'default'}\u0000${message.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      collected.push(message);
      if (collected.length >= limit) finish(false);
    };

    const onMessage = (payload: LiveMessagePayload): void => {
      if (finished || !matches(payload)) return;
      try {
        add(messageFromPayload(payload));
      } catch {
        add({
          id: payload.id,
          account_id: payload.account_id,
          chat_jid: payload.chat_jid,
          sender_jid: payload.sender_jid,
          sender_name: payload.sender_name,
          phone_number: null,
          text: payload.text,
          timestamp: payload.timestamp,
          from_me: payload.from_me ? 1 : 0,
          is_read: 0,
          raw_json: null,
        });
      }
      finish(false);
    };

    profileEvents.on('message', onMessage);

    let backlog: ChatMessage[];
    try {
      backlog = getMessagesAfterCursor(cursor, limit, options.accountId, {
        chatJid: options.chatJid,
        fromMe: includeFromMe ? undefined : false,
      });
    } catch (err) {
      finished = true;
      profileEvents.off('message', onMessage);
      reject(err);
      return;
    }

    if (backlog.length > 0) {
      for (const message of backlog) add(message);
      finish(false);
      return;
    }
    if (finished) return;
    timer = setTimeout(() => finish(true), Math.max(0, options.timeoutMs));
  });
}
