import type { proto } from '@whiskeysockets/baileys';

export interface ReactionTarget {
  id: string;
  chat_jid: string;
  sender_jid: string;
  from_me: number | boolean;
  raw_json?: string | null;
}

/**
 * Build the WhatsApp message key a reaction must reference.
 *
 * The stored raw payload is the source of truth: it carries the addressing
 * fields (LID alternatives, group participant) that WhatsApp needs. The SQL
 * columns are only a fallback for legacy rows without a usable raw key.
 */
export function buildReactionKey(target: ReactionTarget): proto.IMessageKey {
  let rawKey: proto.IMessageKey | undefined;
  if (target.raw_json) {
    try {
      rawKey = (JSON.parse(target.raw_json) as { key?: proto.IMessageKey }).key;
    } catch {
      rawKey = undefined;
    }
  }

  const remoteJid = rawKey?.remoteJid || target.chat_jid;
  const key: proto.IMessageKey = {
    ...(rawKey || {}),
    remoteJid,
    fromMe: typeof rawKey?.fromMe === 'boolean' ? rawKey.fromMe : Boolean(target.from_me),
    id: rawKey?.id || target.id,
  };

  if (remoteJid.endsWith('@g.us') && !key.participant && target.sender_jid) {
    key.participant = target.sender_jid;
  }

  return key;
}

/**
 * A WhatsApp reaction is a single emoji (or any single grapheme). An empty
 * string means "remove my reaction".
 */
export function normalizeReactionEmoji(input: string): string {
  const emoji = (input || '').trim();
  if (!emoji) return '';
  if (emoji.length > 64) {
    throw new Error('Reaction must be a single emoji, or an empty string to remove the reaction.');
  }

  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  const graphemeCount = Array.from(segmenter.segment(emoji)).length;
  if (graphemeCount !== 1) {
    throw new Error('Reaction must be a single emoji, or an empty string to remove the reaction.');
  }

  return emoji;
}
