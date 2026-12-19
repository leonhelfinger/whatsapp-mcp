import type { proto } from '@whiskeysockets/baileys';
import { getMessageById } from '../db/index.js';

/**
 * Resolve a stored message into the WAMessage object Baileys needs for quoting.
 * The target must belong to the same account and the same chat.
 */
export function resolveQuotedMessage(
  accountId: string,
  chatJid: string,
  messageId: string
): proto.IWebMessageInfo {
  const target = getMessageById(messageId, accountId);
  if (!target) {
    throw new Error(
      `Quoted message "${messageId}" was not found for WhatsApp account "${accountId}".`
    );
  }
  if (target.chat_jid !== chatJid) {
    throw new Error(`Quoted message "${messageId}" belongs to a different chat.`);
  }
  if (!target.raw_json) {
    throw new Error(`Quoted message "${messageId}" has no stored raw payload to quote.`);
  }

  try {
    const parsed = JSON.parse(target.raw_json) as proto.IWebMessageInfo;
    if (!parsed?.message) throw new Error('missing message payload');
    return parsed;
  } catch {
    throw new Error(`Quoted message "${messageId}" has an invalid stored raw payload.`);
  }
}
