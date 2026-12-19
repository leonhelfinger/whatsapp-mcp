import { normalizeMessageContent, type proto } from '@whiskeysockets/baileys';

import { logger } from '../logger.js';
export interface MessageKeyLike {
  senderPn?: string | null;
  remoteJidAlt?: string | null;
  participantPn?: string | null;
  participantAlt?: string | null;
  participant?: string | null;
  remoteJid?: string | null;
}

export function extractMessageText(rawMessage?: proto.IMessage | null): string {
  if (!rawMessage) return '';
  try {
    const msg = normalizeMessageContent(rawMessage) || rawMessage;
    if (!msg) return '';

    if (msg.conversation) return msg.conversation;
    if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;

    if (msg.imageMessage) {
      const caption = msg.imageMessage.caption ? `: "${msg.imageMessage.caption}"` : '';
      const dims =
        msg.imageMessage.width && msg.imageMessage.height
          ? ` (${msg.imageMessage.width}x${msg.imageMessage.height})`
          : '';
      return `[Image${dims}]${caption}`;
    }

    if (msg.videoMessage) {
      const caption = msg.videoMessage.caption ? `: "${msg.videoMessage.caption}"` : '';
      const dur = msg.videoMessage.seconds ? ` (${msg.videoMessage.seconds}s)` : '';
      return `[Video${dur}]${caption}`;
    }

    if (msg.documentMessage) {
      const name = msg.documentMessage.fileName || 'file';
      const caption = msg.documentMessage.caption ? ` - "${msg.documentMessage.caption}"` : '';
      return `[Document: ${name}]${caption}`;
    }

    if (msg.reactionMessage) {
      const emoji = msg.reactionMessage.text || '';
      const targetId = msg.reactionMessage.key?.id;
      if (!emoji) {
        return targetId ? `[Removed reaction on msg ${targetId}]` : '[Removed reaction]';
      }
      return targetId ? `[Reaction: ${emoji} on msg ${targetId}]` : `[Reaction: ${emoji}]`;
    }

    const poll = msg.pollCreationMessage || msg.pollCreationMessageV2 || msg.pollCreationMessageV3;
    if (poll?.name) {
      const optionsList = (poll.options || [])
        .map((opt, idx) => `${idx + 1}. ${opt.optionName || 'Option'}`)
        .join(', ');
      const selectable = poll.selectableOptionsCount
        ? ` (Select up to ${poll.selectableOptionsCount})`
        : '';
      return `[Poll: "${poll.name}"] Options: ${optionsList || 'None'}${selectable}`;
    }

    if (msg.pollUpdateMessage) {
      return '[Poll Vote]';
    }

    if (msg.audioMessage) {
      const dur = msg.audioMessage.seconds ? ` (${msg.audioMessage.seconds}s)` : '';
      const ptt = msg.audioMessage.ptt ? 'Voice Note' : 'Audio';
      return `[${ptt}${dur}]`;
    }

    if (msg.stickerMessage) return '[Sticker]';

    if (msg.locationMessage) {
      const name =
        msg.locationMessage.name ||
        msg.locationMessage.address ||
        `${msg.locationMessage.degreesLatitude}, ${msg.locationMessage.degreesLongitude}`;
      return `[Location: ${name}]`;
    }
    if (msg.liveLocationMessage) return '[Live Location]';

    if (msg.contactMessage?.displayName) return `[Contact: ${msg.contactMessage.displayName}]`;
    if (msg.contactsArrayMessage) {
      return `[Contacts: ${msg.contactsArrayMessage.contacts?.length || 0} shared]`;
    }

    if (msg.buttonsResponseMessage?.selectedButtonId) {
      return (
        msg.buttonsResponseMessage.selectedDisplayText ||
        msg.buttonsResponseMessage.selectedButtonId
      );
    }
    if (msg.listResponseMessage?.singleSelectReply?.selectedRowId) {
      return (
        msg.listResponseMessage.title || msg.listResponseMessage.singleSelectReply.selectedRowId
      );
    }
    if (msg.templateButtonReplyMessage?.selectedId) {
      return (
        msg.templateButtonReplyMessage.selectedDisplayText ||
        msg.templateButtonReplyMessage.selectedId
      );
    }

    if (msg.groupInviteMessage) {
      return `[Group Invite: ${msg.groupInviteMessage.groupName || 'Group'}]`;
    }

    return '';
  } catch (err) {
    logger.warn({ err: err }, '[whatsapp] extractMessageText caught error:');
    return '[Unknown Message Format]';
  }
}

export function extractPhoneNumberFromJid(jid?: string | null): string | null {
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return null;
  const user = jid.split('@')[0];
  const clean = user.split(':')[0].replace(/\D/g, '');
  return clean || null;
}

export function extractRealPhoneFromMessageKey(key?: MessageKeyLike | null): string | null {
  if (!key) return null;
  const candidates = [
    key.senderPn,
    key.remoteJidAlt,
    key.participantPn,
    key.participantAlt,
    key.participant,
    key.remoteJid,
  ];
  for (const c of candidates) {
    const pn = extractPhoneNumberFromJid(c);
    if (pn) return pn;
  }
  return null;
}
