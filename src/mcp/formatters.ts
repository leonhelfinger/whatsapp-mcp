import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeMessageContent, type proto } from '@whiskeysockets/baileys';
import type { z } from 'zod';
import { getPublicUrl } from '../config.js';
import { getDatabase } from '../db/index.js';
import type { ChatMessage, FormattedMessage } from '../types.js';

export interface McpToolContext {
  pinnedAccount?: string;
  resolveAcct: (account?: string) => string;
  accountParam: z.ZodOptional<z.ZodString>;
}

export function jsonToolResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function errorToolResult(prefix: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: `${prefix}: ${message}`,
      },
    ],
  };
}

export function safeIsoDate(ts?: number | string | null): string | null {
  if (ts === null || ts === undefined || ts === '') return null;
  const num = Number(ts);
  if (isNaN(num) || num <= 0) return null;
  try {
    const d = new Date(num);
    return isNaN(d.getTime()) ? null : d.toISOString();
  } catch {
    return null;
  }
}

export function formatMessageForMcp(m: ChatMessage, chatName?: string | null): FormattedMessage {
  let mediaType: FormattedMessage['media_type'] = 'text';
  let pollDetails: FormattedMessage['poll_details'];
  let reactionDetails: FormattedMessage['reaction_details'];
  let mediaInfo: FormattedMessage['media_info'];
  let hasMedia = false;

  if (m.raw_json) {
    try {
      const parsed = JSON.parse(m.raw_json) as { message?: proto.IMessage };
      const content = normalizeMessageContent(parsed.message) || parsed.message;
      if (content) {
        if (content.imageMessage) {
          mediaType = 'image';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.imageMessage.mimetype || 'image/jpeg',
            file_size: Number(content.imageMessage.fileLength) || undefined,
            width: content.imageMessage.width || undefined,
            height: content.imageMessage.height || undefined,
          };
        } else if (content.videoMessage) {
          mediaType = 'video';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.videoMessage.mimetype || 'video/mp4',
            file_size: Number(content.videoMessage.fileLength) || undefined,
            seconds: content.videoMessage.seconds || undefined,
          };
        } else if (content.audioMessage) {
          mediaType = 'audio';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.audioMessage.mimetype || 'audio/ogg',
            seconds: content.audioMessage.seconds || undefined,
            is_voice_note: Boolean(content.audioMessage.ptt),
          };
        } else if (content.documentMessage) {
          mediaType = 'document';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.documentMessage.mimetype || 'application/octet-stream',
            file_size: Number(content.documentMessage.fileLength) || undefined,
            filename: content.documentMessage.fileName || undefined,
          };
        } else if (content.stickerMessage) {
          mediaType = 'sticker';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.stickerMessage.mimetype || 'image/webp',
          };
        } else if (content.reactionMessage) {
          mediaType = 'reaction';
          const targetId = content.reactionMessage.key?.id;
          let targetSender: string | null = null;
          let targetSnippet: string | null = null;
          if (targetId) {
            try {
              const db = getDatabase();
              const targetRow = db
                .prepare('SELECT sender_name, text FROM messages WHERE id = ?')
                .get(targetId) as { sender_name: string | null; text: string | null } | undefined;
              if (targetRow) {
                targetSender = targetRow.sender_name || null;
                targetSnippet = targetRow.text ? targetRow.text.slice(0, 50) : null;
              }
            } catch {
              // Ignore target lookup failures
            }
          }
          reactionDetails = {
            emoji: content.reactionMessage.text || '',
            target_message_id: targetId || null,
            target_sender: targetSender,
            target_snippet: targetSnippet,
          };
        } else {
          const poll =
            content.pollCreationMessage ||
            content.pollCreationMessageV2 ||
            content.pollCreationMessageV3;
          if (poll?.name) {
            mediaType = 'poll';
            pollDetails = {
              question: poll.name,
              options: (poll.options || []).map((o) => o.optionName || ''),
              selectable_count: poll.selectableOptionsCount || 1,
            };
          } else if (content.locationMessage) {
            mediaType = 'location';
          } else if (content.contactMessage || content.contactsArrayMessage) {
            mediaType = 'contact';
          }
        }
      }
    } catch {
      // Fall back to plain message fields when raw_json cannot be parsed
    }
  }

  return {
    id: m.id,
    chat_jid: m.chat_jid,
    chat_name: chatName || null,
    sender_jid: m.sender_jid,
    sender_name: m.sender_name,
    phone_number: m.phone_number,
    text: m.text,
    from_me: Boolean(m.from_me),
    media_type: mediaType,
    has_media: hasMedia,
    media_url: hasMedia ? `${getPublicUrl()}/media/${encodeURIComponent(m.id)}` : undefined,
    poll_details: pollDetails,
    reaction_details: reactionDetails,
    media_info: mediaInfo,
    timestamp: safeIsoDate(m.timestamp) || new Date().toISOString(),
    timestamp_ms: m.timestamp,
  };
}

export const MCP_SERVER_INSTRUCTIONS = `You are connected to a WhatsApp Remote MCP Server with an automatic Contact & Group Profile System.

MANDATORY WORKFLOW RULES:
1. BEFORE DRAFTING OR SENDING ANY MESSAGE:
   - Always call \`get_writing_brief\` for the target contact or group first.
   - Mirror the user's exact communication style, preferred language/dialect/slang, emoji habits, capitalization, message length, explicit writing guidelines (Do's & Don'ts), pinned notes, and real sample replies.
   - Never violate \`pinned_notes\` or \`pinned_labels\`.

2. AUTOMATIC PROFILE MAINTENANCE AFTER READING MESSAGES:
   - Whenever you read messages via \`get_chat_history\` or \`get_unread_messages\`, check the attached \`contact_profile\`.
   - If \`needs_ai_refresh\` is true (or if \`relationship\`, \`bio_and_facts\`, or \`writing_guidelines\` are empty/outdated based on newly read messages), call \`update_contact_profile\` to enrich and update the profile.
   - Write profile metadata (\`bio_and_facts\`, \`relationship\`, \`communication_style\`, \`writing_guidelines\`) in English while recording the contact's \`preferred_languages\`.
   - Never pass \`allow_overwrite_pinned: true\` unless the user explicitly asks to edit pinned notes or pinned labels.
   - Extract shared bank accounts, addresses, emails, phone numbers, IDs, or key links into \`shared_details\`.
   - Keep \`ongoing_topics\` concise and current.`;

export type ToolRegistrar = (server: McpServer, ctx: McpToolContext) => void;
