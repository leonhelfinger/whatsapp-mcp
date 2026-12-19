import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'node:fs';
import { z } from 'zod';
import {
  getAllChatHistories,
  getChatHistory,
  getDatabase,
  getRecentMessagesFeed,
  getUnreadMessages,
  listRecentChats,
  searchChats,
  searchMessages,
} from '../../db/index.js';
import { getPublicUrl } from '../../config.js';
import { getProfileByJid, toCompactSummary } from '../../profiles/index.js';
import {
  downloadAndSaveMedia,
  requestChatHistory,
  sendWhatsAppReaction,
  sendWhatsAppMessage,
} from '../../whatsapp/index.js';
import { convertAudioToMp3 } from '../../whatsapp/mp3.js';
import type { ChatMessage } from '../../types.js';
import { buildViewMediaContent, type ViewableMediaType } from '../media.js';
import {
  errorToolResult,
  formatMessageForMcp,
  getReactionSummaries,
  jsonToolResult,
  safeIsoDate,
  type McpToolContext,
} from '../formatters.js';

const VIEWABLE_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

export function registerMessagingTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'get_unread_messages',
    'Returns incoming unread WhatsApp messages including sender info, text, timestamp, and compact contact_profiles.',
    {
      limit: z
        .number()
        .optional()
        .default(50)
        .describe('Maximum number of unread messages to retrieve (default: 50)'),
      mark_as_read: z
        .boolean()
        .optional()
        .default(true)
        .describe('Whether to mark retrieved messages as read in the database (default: true)'),
      account: ctx.accountParam,
    },
    async ({ limit, mark_as_read, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const messages = getUnreadMessages(limit, mark_as_read, acctId);
        const reactionSummaries = getReactionSummaries(messages);
        const uniqueJids = Array.from(new Set(messages.map((m) => m.chat_jid)));
        const profilesMap: Record<string, unknown> = {};
        for (const jid of uniqueJids) {
          const compact = toCompactSummary(
            getProfileByJid(jid, acctId === 'all' ? undefined : acctId)
          );
          if (compact) profilesMap[jid] = compact;
        }
        const refreshNeeded = Object.values(profilesMap)
          .filter((p): p is { needs_ai_refresh: boolean; display_name: string | null; jid: string } =>
            Boolean(p && typeof p === 'object' && 'needs_ai_refresh' in p && (p as { needs_ai_refresh: boolean }).needs_ai_refresh)
          )
          .map((p) => p.display_name || p.jid);

        return jsonToolResult({
          count: messages.length,
          marked_as_read: mark_as_read,
          contact_profiles: profilesMap,
          ai_action_hint:
            refreshNeeded.length > 0
              ? `Profiles with needs_ai_refresh=true: ${refreshNeeded.join(', ')}. Automatically call update_contact_profile after reading if new facts, topics, or style details are present.`
              : undefined,
          messages: messages.map((m) => formatMessageForMcp(m, undefined, reactionSummaries)),
        });
      } catch (err) {
        return errorToolResult('Error retrieving unread messages', err);
      }
    }
  );

  server.tool(
    'get_chat_history',
    'Retrieves the last N messages from a specific WhatsApp chat, group, or contact, plus its compact contact_profile.',
    {
      phone_number: z
        .string()
        .describe(
          'Target identifier: Contact name, group title (e.g. "Engineering Team"), phone number (e.g. "+15551234567"), or WhatsApp JID'
        ),
      limit: z
        .number()
        .optional()
        .default(20)
        .describe('Number of messages to retrieve (default: 20, max: 100)'),
      account: ctx.accountParam,
    },
    async ({ phone_number, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const effectiveLimit = Math.min(Math.max(1, limit || 20), 100);
        const { chat, messages } = getChatHistory(phone_number, effectiveLimit, acctId);

        if (!chat) {
          return jsonToolResult({
            query: phone_number,
            resolved_chat: null,
            message_count: 0,
            messages: [],
            note: `Could not resolve "${phone_number}" to any known WhatsApp contact, group, or phone number.`,
          });
        }

        if (messages.length === 0 && chat.jid) {
          requestChatHistory(
            chat.jid,
            effectiveLimit,
            acctId === 'all' ? chat.account_id : acctId
          ).catch((e) => console.warn('[mcp] Background history request failed:', e));
        }

        const profileSummary = chat.jid
          ? toCompactSummary(
              getProfileByJid(chat.jid, acctId === 'all' ? chat.account_id : acctId)
            )
          : null;
        const reactionSummaries = getReactionSummaries(messages);

        return jsonToolResult({
          query: phone_number,
          resolved_chat: {
            name: chat.name || null,
            jid: chat.jid || null,
            phone_number: chat.phone_number || null,
            is_group: chat.jid ? chat.jid.endsWith('@g.us') : false,
          },
          contact_profile: profileSummary,
          ai_action_hint:
            profileSummary?.needs_ai_refresh && messages.length > 0
              ? 'This contact profile has needs_ai_refresh=true. Automatically call update_contact_profile with any new facts, ongoing topics, language/style nuances, or writing guidelines observed in these messages.'
              : undefined,
          message_count: messages.length,
          messages: messages.map((m) => formatMessageForMcp(m, chat.name, reactionSummaries)),
          note:
            messages.length === 0
              ? 'No messages found in local database for this conversation yet. A background history request has been dispatched.'
              : undefined,
        });
      } catch (err) {
        return errorToolResult('Error retrieving chat history', err);
      }
    }
  );

  server.tool(
    'get_recent_messages_feed',
    'Returns a unified chronological feed of the most recent messages across all WhatsApp chats with sender info, reactions, polls, and media links.',
    {
      limit: z
        .number()
        .optional()
        .default(50)
        .describe('Maximum number of recent messages to return (default: 50, max: 100)'),
      chat_type: z
        .enum(['all', 'groups_only', 'direct_only'])
        .optional()
        .default('all')
        .describe('Filter by chat type: "all", "groups_only", or "direct_only"'),
      account: ctx.accountParam,
    },
    async ({ limit, chat_type, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const effectiveLimit = Math.min(Math.max(1, limit || 50), 100);
        const rows = getRecentMessagesFeed(effectiveLimit, chat_type, acctId);
        const reactionSummaries = getReactionSummaries(rows);
        return jsonToolResult({
          count: rows.length,
          chat_type_filter: chat_type,
          feed: rows.map((r) => formatMessageForMcp(r, r.chat_name, reactionSummaries)),
        });
      } catch (err) {
        return errorToolResult('Error retrieving recent messages feed', err);
      }
    }
  );

  server.tool(
    'get_all_chat_history',
    'Returns conversation history across all active WhatsApp chats, grouped by conversation, with the last N messages per chat.',
    {
      limit_per_chat: z
        .number()
        .optional()
        .default(5)
        .describe('Number of recent messages to retrieve per conversation (default: 5, max: 20)'),
      only_active: z
        .boolean()
        .optional()
        .default(true)
        .describe('Only include chats that have stored messages (default: true)'),
      account: ctx.accountParam,
    },
    async ({ limit_per_chat, only_active, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const effectiveLimit = Math.min(Math.max(1, limit_per_chat || 5), 20);
        const grouped = getAllChatHistories(effectiveLimit, only_active, acctId);
        const reactionSummaries = getReactionSummaries(grouped.flatMap((g) => g.messages));
        return jsonToolResult({
          total_conversations: grouped.length,
          conversations: grouped.map((g) => ({
            chat_name: g.chat.name,
            chat_jid: g.chat.jid,
            is_group: g.chat.is_group,
            unread_count: g.chat.unread_count,
            message_count: g.message_count,
            last_active: safeIsoDate(g.chat.last_active_time),
            messages: g.messages.map((m) => formatMessageForMcp(m, g.chat.name, reactionSummaries)),
          })),
        });
      } catch (err) {
        return errorToolResult('Error retrieving all chat history', err);
      }
    }
  );

  server.tool(
    'search_messages',
    'Searches message text and sender names across all WhatsApp chats and groups for matching keywords.',
    {
      query: z.string().describe('Search query (keyword, phrase, or sender name)'),
      limit: z.number().optional().default(30).describe('Max results to return (default: 30)'),
      account: ctx.accountParam,
    },
    async ({ query, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const effectiveLimit = Math.min(Math.max(1, limit || 30), 100);
        const rows = searchMessages(query, effectiveLimit, acctId);
        const reactionSummaries = getReactionSummaries(rows);
        return jsonToolResult({
          query,
          matches_count: rows.length,
          messages: rows.map((r) => formatMessageForMcp(r, r.chat_name, reactionSummaries)),
        });
      } catch (err) {
        return errorToolResult('Error searching messages', err);
      }
    }
  );

  server.tool(
    'download_media',
    'Downloads and decrypts media (image, audio, voice note, video, document) from WhatsApp for a specific message ID.',
    {
      message_id: z.string().describe('The ID of the message containing media'),
    },
    async ({ message_id }) => {
      try {
        const result = await downloadAndSaveMedia(message_id);
        return jsonToolResult(result);
      } catch (err) {
        return errorToolResult('Error downloading media', err);
      }
    }
  );

  server.tool(
    'view_media',
    'Shows the attachment of a WhatsApp message to the model. Images and stickers come back as image content, audio as an audio content block (MP3 when ffmpeg is available), the full video and full PDF as embedded resources, and text documents in full. Use the message id from a chat or feed result.',
    {
      message_id: z.string().describe('The ID of the message carrying the attachment'),
      account: ctx.accountParam,
    },
    async ({ message_id, account }) => {
      try {
        const db = getDatabase();
        const row = db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(message_id) as ChatMessage | undefined;
        if (!row) {
          throw new Error(`Message "${message_id}" was not found in the local message database.`);
        }

        const rowAccountId = row.account_id || 'default';
        if (account && account.trim().toLowerCase() !== 'all') {
          const acct = ctx.resolveAcct(account);
          if (acct !== rowAccountId) {
            throw new Error(
              `Message "${message_id}" belongs to WhatsApp account "${rowAccountId}", not "${acct}".`
            );
          }
        }

        const formatted = formatMessageForMcp(row);
        if (!formatted.has_media || !VIEWABLE_MEDIA_TYPES.has(formatted.media_type)) {
          throw new Error('This message has no downloadable media attachment.');
        }

        const downloaded = await downloadAndSaveMedia(message_id);
        if (!downloaded.success || !downloaded.filePath) {
          throw new Error(downloaded.error || 'Media download failed');
        }

        let filePath = downloaded.filePath;
        let mimetype = downloaded.mimetype || 'application/octet-stream';
        let fileSize = downloaded.fileSize || 0;
        let fileName = downloaded.fileName || message_id;
        let convertedToMp3 = false;

        if (formatted.media_type === 'audio' && mimetype !== 'audio/mpeg') {
          const mp3 = await convertAudioToMp3(filePath, message_id);
          if (mp3.success && mp3.filePath) {
            filePath = mp3.filePath;
            fileSize = mp3.fileSize || 0;
            mimetype = 'audio/mpeg';
            fileName = `${message_id}.mp3`;
            convertedToMp3 = true;
          } else if (mp3.error) {
            console.warn(`[mcp] MP3 conversion unavailable for ${message_id}: ${mp3.error}`);
          }
        }

        const buffer = fs.readFileSync(filePath);
        if (!fileSize) fileSize = buffer.length;
        const info = formatted.media_info || {};
        const mediaUrl =
          formatted.media_url || `${getPublicUrl()}/media/${encodeURIComponent(message_id)}`;

        const content = buildViewMediaContent(
          {
            messageId: message_id,
            mediaType: formatted.media_type as ViewableMediaType,
            mimetype,
            fileName,
            fileSize,
            filePath,
            mediaUrl,
            width: info.width,
            height: info.height,
            seconds: info.seconds,
            isVoiceNote: info.is_voice_note,
            convertedToMp3,
          },
          buffer
        );

        return { content };
      } catch (err) {
        return errorToolResult('Error viewing media', err);
      }
    }
  );

  server.tool(
    'send_reaction',
    'Adds or removes an emoji reaction on a WhatsApp message. Pass an empty emoji to remove your reaction.',
    {
      message_id: z.string().describe('The ID of the message to react to'),
      emoji: z
        .string()
        .describe('A single emoji to react with, or an empty string to remove the reaction'),
      account: ctx.accountParam,
    },
    async ({ message_id, emoji, account }) => {
      try {
        const result = await sendWhatsAppReaction(message_id, emoji, account);
        return jsonToolResult({
          status: result.removed ? 'reaction_removed' : 'reaction_sent',
          account_id: result.accountId,
          message_id: result.messageId,
          chat_jid: result.chatJid,
          emoji: result.emoji,
          reaction_message_id: result.reactionMessageId,
          timestamp: safeIsoDate(result.timestamp) || new Date().toISOString(),
        });
      } catch (err) {
        return errorToolResult('Failed to send WhatsApp reaction', err);
      }
    }
  );

  server.tool(
    'send_whatsapp_message',
    'Sends a WhatsApp message to any contact, phone number, group, or JID. Always call get_writing_brief first so your message matches their language, tone, and guidelines.',
    {
      recipient_number: z
        .string()
        .describe(
          'Recipient phone number (e.g. "+15551234567"), group title, contact name, or JID'
        ),
      text: z.string().describe('Message content text to send'),
      account: ctx.accountParam,
    },
    async ({ recipient_number, text, account }) => {
      try {
        const targetAcct =
          account && account.toLowerCase() !== 'all' ? account : ctx.pinnedAccount;
        const result = await sendWhatsAppMessage(recipient_number, text, targetAcct);
        return jsonToolResult({
          status: 'sent',
          account_id: result.accountId,
          message_id: result.messageId,
          recipient: result.recipient,
          timestamp: safeIsoDate(result.timestamp) || new Date().toISOString(),
        });
      } catch (err) {
        return errorToolResult('Failed to send WhatsApp message', err);
      }
    }
  );

  server.tool(
    'list_recent_chats',
    'Returns the list of recent WhatsApp conversations and groups with names, JIDs, last active time, and unread counts.',
    {
      limit: z
        .number()
        .optional()
        .default(30)
        .describe('Maximum number of chats to return (default: 30)'),
      account: ctx.accountParam,
    },
    async ({ limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const chats = listRecentChats(limit || 30, acctId);
        return jsonToolResult({
          count: chats.length,
          chats: chats.map((c) => ({
            jid: c.jid,
            name: c.name,
            phone_number: c.phone_number,
            is_group: c.is_group,
            last_message: c.last_message_text,
            last_active: safeIsoDate(c.last_active_time),
            unread_count: c.unread_count,
          })),
        });
      } catch (err) {
        return errorToolResult('Error listing recent chats', err);
      }
    }
  );

  server.tool(
    'search_chats',
    'Searches conversations, groups, contact names, and phone numbers for a query string.',
    {
      query: z.string().describe('Search term (group title, contact name, phone number, or text)'),
      limit: z.number().optional().default(20).describe('Max results (default: 20)'),
      account: ctx.accountParam,
    },
    async ({ query, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const matches = searchChats(query, limit || 20, acctId);
        return jsonToolResult({
          query,
          matches_count: matches.length,
          chats: matches.map((c) => ({
            jid: c.jid,
            name: c.name,
            phone_number: c.phone_number,
            is_group: c.is_group,
            last_message: c.last_message_text,
            last_active: safeIsoDate(c.last_active_time),
          })),
        });
      } catch (err) {
        return errorToolResult('Error searching chats', err);
      }
    }
  );

  server.tool(
    'list_groups',
    'Returns all WhatsApp groups the connected account participates in, with group title and JID.',
    {
      account: ctx.accountParam,
    },
    async ({ account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const allChats = listRecentChats(100, acctId);
        const groups = allChats.filter((c) => c.is_group);
        return jsonToolResult({
          groups_count: groups.length,
          groups: groups.map((g) => ({
            title: g.name,
            jid: g.jid,
            last_message: g.last_message_text,
            last_active: safeIsoDate(g.last_active_time),
          })),
        });
      } catch (err) {
        return errorToolResult('Error listing groups', err);
      }
    }
  );
}
