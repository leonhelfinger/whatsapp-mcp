import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'node:fs';
import { z } from 'zod';
import {
  findChat,
  getAllChatHistories,
  getChatHistory,
  getMessageById,
  getRecentMessagesFeed,
  getUnreadMessages,
  listRecentChats,
  normalizePhoneNumber,
  searchChats,
  searchMessages,
} from '../../db/index.js';
import { getPublicUrl, isDemoMode } from '../../config.js';
import {
  getProfileByJid,
  markProfileRefreshedAfterReply,
  toCompactSummary,
} from '../../profiles/index.js';
import {
  downloadAndSaveMedia,
  requestChatHistory,
  sendWhatsAppMedia,
  sendWhatsAppReaction,
  sendWhatsAppMessage,
} from '../../whatsapp/index.js';
import { convertAudioToMp3 } from '../../whatsapp/mp3.js';
import { buildViewMediaContent, type ViewableMediaType } from '../media.js';
import {
  errorToolResult,
  formatMessageForMcp,
  getReactionSummaries,
  jsonToolResult,
  safeIsoDate,
  type McpToolContext,
} from '../formatters.js';
import { waitForMessages } from '../message-wait.js';
import { getMessageDeliveryState, recordOutboundAudit } from '../../outbound-controls.js';
import {
  createOutboundDraft,
  isOutboundConfirmationRequired,
  summarizeOutboundDraft,
} from '../../outbound-drafts.js';
import { enqueueOutbox, isPermanentOutboxError } from '../../outbound-outbox.js';
import { getQuietHoursStatus, serializeQuietHoursStatus } from '../../quiet-hours.js';

import { logger } from '../../logger.js';
const VIEWABLE_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

function logOutboundAudit(
  accountId: string | undefined,
  tool: string,
  status: 'sent' | 'blocked' | 'failed' | 'drafted' | 'queued',
  input: { recipientJid?: string | null; messageId?: string | null; detail?: unknown } = {},
  authLabel?: string
): void {
  try {
    recordOutboundAudit({
      accountId: accountId || 'unknown',
      tool,
      status,
      recipientJid: input.recipientJid ?? null,
      messageId: input.messageId ?? null,
      detail: input.detail === undefined ? null : String(input.detail),
      authLabel: authLabel ?? null,
    });
  } catch (err) {
    logger.warn({ err }, '[mcp] Failed to write outbound audit entry');
  }
}

function assertForceNowAllowed(ctx: McpToolContext, forceNow?: boolean): void {
  if (forceNow === true && !ctx.authScopes.includes('admin')) {
    throw new Error('force_now requires the admin scope.');
  }
}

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
        const shouldMarkRead = mark_as_read && !isDemoMode();
        const messages = getUnreadMessages(limit, shouldMarkRead, acctId);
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
          marked_as_read: shouldMarkRead,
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
          ).catch((e) => logger.warn({ err: e }, '[mcp] Background history request failed:'));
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
    'wait_for_messages',
    'Long-polls for new WhatsApp messages for up to 55 seconds. Incoming messages only by default. Pass the returned cursor to the next call so messages arriving between calls are not missed.',
    {
      timeout_seconds: z
        .number()
        .int()
        .min(1)
        .max(55)
        .optional()
        .default(25)
        .describe('How long to wait for a new message in seconds (default: 25, max: 55)'),
      cursor: z
        .string()
        .optional()
        .describe('Opaque cursor returned by the previous wait_for_messages call'),
      chat: z
        .string()
        .optional()
        .describe('Restrict to a contact name, group title, phone number, or exact chat JID'),
      include_from_me: z
        .boolean()
        .optional()
        .default(false)
        .describe('Also match outgoing messages (default: false, incoming only)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(20)
        .describe('Maximum messages to return (default: 20)'),
      account: ctx.accountParam,
    },
    async ({ timeout_seconds, cursor, chat, include_from_me, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        let chatJid: string | undefined;
        if (chat) {
          const matched = findChat(chat, acctId);
          if (!matched) {
            throw new Error(`Could not resolve chat "${chat}" to a known WhatsApp conversation.`);
          }
          chatJid = matched.jid;
        }

        const result = await waitForMessages({
          accountId: acctId,
          chatJid,
          includeFromMe: include_from_me,
          cursor,
          timeoutMs: timeout_seconds * 1000,
          limit,
        });

        const chatNames = new Map(
          listRecentChats(200, acctId).map((entry) => [
            `${entry.account_id || 'default'}:${entry.jid}`,
            entry.name,
          ])
        );
        const reactionSummaries = getReactionSummaries(result.messages);
        return jsonToolResult({
          timed_out: result.timed_out,
          waited_ms: result.waited_ms,
          cursor: result.cursor,
          count: result.messages.length,
          messages: result.messages.map((message) =>
            formatMessageForMcp(
              message,
              chatNames.get(`${message.account_id || 'default'}:${message.chat_jid}`) ?? null,
              reactionSummaries
            )
          ),
          note: result.timed_out
            ? 'No matching message arrived before the timeout. Call again with the returned cursor.'
            : undefined,
        });
      } catch (err) {
        return errorToolResult('Error waiting for messages', err);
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
    'Searches message text and sender names with SQLite FTS5. Supports optional chat, from_me, after and before filters.',
    {
      query: z.string().describe('Search query (keyword, phrase, or sender name)'),
      limit: z.number().optional().default(30).describe('Max results to return (default: 30)'),
      chat: z
        .string()
        .optional()
        .describe('Restrict to a contact name, group title, phone number, or JID (includes merged JIDs)'),
      from_me: z.boolean().optional().describe('Only messages sent by you (true) or received (false)'),
      after: z
        .union([z.string(), z.number()])
        .optional()
        .describe('Only messages at or after this ISO date or Unix millisecond timestamp'),
      before: z
        .union([z.string(), z.number()])
        .optional()
        .describe('Only messages at or before this ISO date or Unix millisecond timestamp'),
      unanswered: z
        .boolean()
        .optional()
        .describe('Only incoming messages with no later outbound reply in the same chat'),
      has_media: z
        .boolean()
        .optional()
        .describe('Set true to only return messages that contain a media attachment'),
      account: ctx.accountParam,
    },
    async ({ query, limit, chat, from_me, after, before, unanswered, has_media, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const effectiveLimit = Math.min(Math.max(1, limit || 30), 100);
        const rows = searchMessages(query, effectiveLimit, acctId, {
          chat,
          from_me,
          after,
          before,
          unanswered,
          has_media,
        });
        const reactionSummaries = getReactionSummaries(rows);
        return jsonToolResult({
          query,
          filters: {
            chat: chat ?? null,
            from_me: from_me ?? null,
            after: after ?? null,
            before: before ?? null,
            unanswered: unanswered ?? null,
            has_media: has_media ?? null,
          },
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
      account: ctx.accountParam,
    },
    async ({ message_id, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const result = await downloadAndSaveMedia(
          message_id,
          acctId === 'all' ? undefined : acctId
        );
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
        const acctId = ctx.resolveAcct(account);
        const row = getMessageById(message_id, acctId === 'all' ? undefined : acctId);
        if (!row) {
          const elsewhere = getMessageById(message_id);
          if (elsewhere) {
            throw new Error(
              `Message "${message_id}" belongs to WhatsApp account "${elsewhere.account_id || 'default'}", not "${acctId}".`
            );
          }
          throw new Error(`Message "${message_id}" was not found in the local message database.`);
        }

        const formatted = formatMessageForMcp(row);
        if (!formatted.has_media || !VIEWABLE_MEDIA_TYPES.has(formatted.media_type)) {
          throw new Error('This message has no downloadable media attachment.');
        }

        const rowAccountId = row.account_id || 'default';
        const downloaded = await downloadAndSaveMedia(message_id, rowAccountId);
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
            logger.warn(`[mcp] MP3 conversion unavailable for ${message_id}: ${mp3.error}`);
          }
        }

        const buffer = fs.readFileSync(filePath);
        if (!fileSize) fileSize = buffer.length;
        const info = formatted.media_info || {};
        const mediaUrl =
          formatted.media_url ||
          `${getPublicUrl()}/media/${encodeURIComponent(
            message_id
          )}?account_id=${encodeURIComponent(rowAccountId)}`;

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
      confirm: z
        .boolean()
        .optional()
        .describe(
          'Required (true) when OUTBOUND_CONFIRMATION=required; confirms the user approved this reaction'
        ),
      force_now: z
        .boolean()
        .optional()
        .describe('Admin-only: react immediately even during quiet hours'),
      account: ctx.accountParam,
    },
    async ({ message_id, emoji, confirm, force_now, account }) => {
      let targetAcct: string | undefined;
      try {
        targetAcct = ctx.resolveAcct(account);
        if (targetAcct === 'all') {
          throw new Error('send_reaction needs a specific account, not "all".');
        }
        assertForceNowAllowed(ctx, force_now);
        if (isOutboundConfirmationRequired() && confirm !== true) {
          return jsonToolResult({
            status: 'confirmation_required',
            sent: false,
            preview: { account_id: targetAcct, message_id, emoji },
            message:
              'Nothing was sent. Ask the user to approve the reaction, then call send_reaction again with confirm: true.',
          });
        }
        const quiet = getQuietHoursStatus();
        if (quiet.active && force_now !== true) {
          return jsonToolResult({
            status: 'quiet_hours',
            sent: false,
            quiet_hours: serializeQuietHoursStatus(quiet),
            message:
              'Reactions are paused during quiet hours. Try again after quiet hours end, or ask an admin to pass force_now: true.',
          });
        }
        const result = await sendWhatsAppReaction(message_id, emoji, targetAcct);
        logOutboundAudit(targetAcct, 'send_reaction', 'sent', {
          recipientJid: result.chatJid,
          messageId: result.reactionMessageId,
          detail: result.removed ? 'reaction removed' : result.emoji,
        }, ctx.authLabel);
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
        logOutboundAudit(targetAcct, 'send_reaction', 'failed', { detail: err }, ctx.authLabel);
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
      reply_to_message_id: z
        .string()
        .optional()
        .describe('Optional message id in the same chat to quote as a reply'),
      force_now: z
        .boolean()
        .optional()
        .describe('Admin-only: send immediately even during quiet hours'),
      account: ctx.accountParam,
    },
    async ({ recipient_number, text, reply_to_message_id, force_now, account }) => {
      let targetAcct: string | undefined;
      try {
        targetAcct = ctx.resolveAcct(account);
        if (targetAcct === 'all') {
          throw new Error('send_whatsapp_message needs a specific account, not "all".');
        }
        assertForceNowAllowed(ctx, force_now);
        const resolved = normalizePhoneNumber(recipient_number, targetAcct);
        if (isOutboundConfirmationRequired()) {
          const draft = createOutboundDraft({
            accountId: targetAcct,
            recipient: recipient_number,
            recipientJid: resolved.jid,
            kind: 'text',
            body: text,
            replyToMessageId: reply_to_message_id ?? null,
            createdBy: ctx.authLabel,
          });
          logOutboundAudit(
            targetAcct,
            'send_whatsapp_message',
            'drafted',
            {
              recipientJid: draft.recipient_jid,
              detail: `confirmation required; draft ${draft.id}: ${text.slice(0, 200)}`,
            },
            ctx.authLabel
          );
          return jsonToolResult({
            status: 'confirmation_required',
            sent: false,
            draft: summarizeOutboundDraft(draft),
            next_step:
              'Nothing was sent because OUTBOUND_CONFIRMATION=required. Show this draft to the user; after they approve, call send_outbound_draft with confirm: true (or approve it in the CRM Outbox).',
          });
        }
        const quiet = getQuietHoursStatus();
        if (quiet.active && force_now !== true) {
          const outbox = enqueueOutbox({
            accountId: targetAcct,
            kind: 'text',
            recipient: recipient_number,
            recipientJid: resolved.jid,
            body: text,
            replyToMessageId: reply_to_message_id ?? null,
            reason: 'quiet_hours',
            createdBy: ctx.authLabel,
          });
          logOutboundAudit(
            targetAcct,
            'send_whatsapp_message',
            'queued',
            {
              recipientJid: outbox.recipient_jid,
              detail: `quiet hours; outbox ${outbox.id}: ${text.slice(0, 160)}`,
            },
            ctx.authLabel
          );
          return jsonToolResult({
            status: 'queued',
            sent: false,
            outbox_id: outbox.id,
            scheduled_for: new Date(outbox.next_attempt_at).toISOString(),
            quiet_hours: serializeQuietHoursStatus(quiet),
            message:
              'Quiet hours are active. The message was queued in the outbox and will be sent automatically when quiet hours end (unless cancelled).',
          });
        }
        const result = await sendWhatsAppMessage(
          recipient_number,
          text,
          targetAcct,
          reply_to_message_id
        );
        logOutboundAudit(targetAcct, 'send_whatsapp_message', 'sent', {
          recipientJid: result.recipient,
          messageId: result.messageId,
          detail: text.slice(0, 200),
        }, ctx.authLabel);
        let profileRefreshed = false;
        try {
          profileRefreshed = Boolean(
            markProfileRefreshedAfterReply(targetAcct, result.recipient)
          );
        } catch (err) {
          logger.warn({ err }, '[mcp] Failed to auto-refresh profile after text reply');
        }
        return jsonToolResult({
          status: 'sent',
          delivery_state: getMessageDeliveryState(result.accountId, result.messageId) ?? 'sent',
          profile_refreshed: profileRefreshed,
          account_id: result.accountId,
          message_id: result.messageId,
          recipient: result.recipient,
          reply_to_message_id: result.replyToMessageId,
          timestamp: safeIsoDate(result.timestamp) || new Date().toISOString(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const blocked = /opted out/i.test(message);
        if (!blocked && !isPermanentOutboxError(message)) {
          try {
            const outbox = enqueueOutbox({
              accountId: targetAcct || 'unknown',
              kind: 'text',
              recipient: recipient_number,
              body: text,
              replyToMessageId: reply_to_message_id ?? null,
              reason: 'retry',
              createdBy: ctx.authLabel,
            });
            logOutboundAudit(
              targetAcct,
              'send_whatsapp_message',
              'queued',
              {
                recipientJid: outbox.recipient_jid,
                detail: `transient failure queued; outbox ${outbox.id}: ${message}`,
              },
              ctx.authLabel
            );
            return jsonToolResult({
              status: 'queued',
              sent: false,
              outbox_id: outbox.id,
              attempts: 0,
              next_attempt_at: new Date(outbox.next_attempt_at).toISOString(),
              last_error: message,
              message:
                'Sending failed transiently (for example the account is not connected). The message is saved in the outbox and will be retried automatically.',
            });
          } catch (queueErr) {
            logger.warn({ err: queueErr }, '[outbox] Failed to queue transient text message');
          }
        }
        logOutboundAudit(
          targetAcct,
          'send_whatsapp_message',
          blocked ? 'blocked' : 'failed',
          { detail: err },
          ctx.authLabel
        );
        return errorToolResult('Failed to send WhatsApp message', err);
      }
    }
  );

  server.tool(
    'send_media',
    'Sends an image, video, audio or document from a local file path or http(s) URL. Supports captions, voice notes (ptt), documents, and quoted replies.',
    {
      recipient_number: z
        .string()
        .describe('Recipient phone number, group title, contact name, or JID'),
      media_type: z
        .enum(['image', 'video', 'audio', 'document'])
        .describe('Kind of WhatsApp media to send'),
      source: z
        .string()
        .describe('Local file path or http(s) URL for the media (maximum 25 MB)'),
      caption: z.string().optional().describe('Optional caption (not supported for audio)'),
      file_name: z.string().optional().describe('File name shown for document attachments'),
      mimetype: z
        .string()
        .optional()
        .describe('Optional MIME type; inferred from headers or file extension when omitted'),
      ptt: z.boolean().optional().describe('Send audio as a WhatsApp voice note'),
      reply_to_message_id: z
        .string()
        .optional()
        .describe('Optional message id in the same chat to quote as a reply'),
      force_now: z
        .boolean()
        .optional()
        .describe('Admin-only: send immediately even during quiet hours'),
      account: ctx.accountParam,
    },
    async ({
      recipient_number,
      media_type,
      source,
      caption,
      file_name,
      mimetype,
      ptt,
      reply_to_message_id,
      force_now,
      account,
    }) => {
      let targetAcct: string | undefined;
      try {
        targetAcct = ctx.resolveAcct(account);
        if (targetAcct === 'all') {
          throw new Error('send_media needs a specific account, not "all".');
        }
        assertForceNowAllowed(ctx, force_now);
        const resolved = normalizePhoneNumber(recipient_number, targetAcct);
        if (isOutboundConfirmationRequired()) {
          const draft = createOutboundDraft({
            accountId: targetAcct,
            recipient: recipient_number,
            recipientJid: resolved.jid,
            kind: 'media',
            body: caption ?? '',
            mediaType: media_type,
            source,
            fileName: file_name ?? null,
            mimetype: mimetype ?? null,
            ptt: Boolean(ptt),
            replyToMessageId: reply_to_message_id ?? null,
            createdBy: ctx.authLabel,
          });
          logOutboundAudit(
            targetAcct,
            'send_media',
            'drafted',
            {
              recipientJid: draft.recipient_jid,
              detail: `confirmation required; draft ${draft.id}: [${media_type}] ${source}`,
            },
            ctx.authLabel
          );
          return jsonToolResult({
            status: 'confirmation_required',
            sent: false,
            draft: summarizeOutboundDraft(draft),
            next_step:
              'Nothing was sent because OUTBOUND_CONFIRMATION=required. Show this draft to the user; after they approve, call send_outbound_draft with confirm: true (or approve it in the CRM Outbox).',
          });
        }
        const quiet = getQuietHoursStatus();
        if (quiet.active && force_now !== true) {
          const outbox = enqueueOutbox({
            accountId: targetAcct,
            kind: 'media',
            recipient: recipient_number,
            recipientJid: resolved.jid,
            body: caption ?? '',
            mediaType: media_type,
            source,
            fileName: file_name ?? null,
            mimetype: mimetype ?? null,
            ptt: Boolean(ptt),
            replyToMessageId: reply_to_message_id ?? null,
            reason: 'quiet_hours',
            createdBy: ctx.authLabel,
          });
          logOutboundAudit(
            targetAcct,
            'send_media',
            'queued',
            {
              recipientJid: outbox.recipient_jid,
              detail: `quiet hours; outbox ${outbox.id}: [${media_type}] ${source}`,
            },
            ctx.authLabel
          );
          return jsonToolResult({
            status: 'queued',
            sent: false,
            outbox_id: outbox.id,
            scheduled_for: new Date(outbox.next_attempt_at).toISOString(),
            quiet_hours: serializeQuietHoursStatus(quiet),
            message:
              'Quiet hours are active. The media message was queued in the outbox and will be sent automatically when quiet hours end (unless cancelled).',
          });
        }
        const result = await sendWhatsAppMedia({
          recipientIdentifier: recipient_number,
          mediaType: media_type,
          source,
          caption,
          fileName: file_name,
          mimetype,
          ptt,
          replyToMessageId: reply_to_message_id,
          accountIdentifier: targetAcct,
        });
        logOutboundAudit(targetAcct, 'send_media', 'sent', {
          recipientJid: result.recipient,
          messageId: result.messageId,
          detail: caption || `[${result.mediaType}] ${result.fileName}`,
        }, ctx.authLabel);
        let profileRefreshed = false;
        try {
          profileRefreshed = Boolean(
            markProfileRefreshedAfterReply(targetAcct, result.recipient)
          );
        } catch (err) {
          logger.warn({ err }, '[mcp] Failed to auto-refresh profile after media reply');
        }
        return jsonToolResult({
          status: 'sent',
          delivery_state: getMessageDeliveryState(result.accountId, result.messageId) ?? 'sent',
          profile_refreshed: profileRefreshed,
          account_id: result.accountId,
          message_id: result.messageId,
          recipient: result.recipient,
          media_type: result.mediaType,
          mimetype: result.mimetype,
          file_size: result.fileSize,
          file_name: result.fileName,
          reply_to_message_id: result.replyToMessageId,
          timestamp: safeIsoDate(result.timestamp) || new Date().toISOString(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const blocked = /opted out/i.test(message);
        if (!blocked && !isPermanentOutboxError(message)) {
          try {
            const outbox = enqueueOutbox({
              accountId: targetAcct || 'unknown',
              kind: 'media',
              recipient: recipient_number,
              body: caption ?? '',
              mediaType: media_type,
              source,
              fileName: file_name ?? null,
              mimetype: mimetype ?? null,
              ptt: Boolean(ptt),
              replyToMessageId: reply_to_message_id ?? null,
              reason: 'retry',
              createdBy: ctx.authLabel,
            });
            logOutboundAudit(
              targetAcct,
              'send_media',
              'queued',
              {
                recipientJid: outbox.recipient_jid,
                detail: `transient failure queued; outbox ${outbox.id}: ${message}`,
              },
              ctx.authLabel
            );
            return jsonToolResult({
              status: 'queued',
              sent: false,
              outbox_id: outbox.id,
              attempts: 0,
              next_attempt_at: new Date(outbox.next_attempt_at).toISOString(),
              last_error: message,
              message:
                'Sending failed transiently (for example the account is not connected). The media message is saved in the outbox and will be retried automatically.',
            });
          } catch (queueErr) {
            logger.warn({ err: queueErr }, '[outbox] Failed to queue transient media message');
          }
        }
        logOutboundAudit(
          targetAcct,
          'send_media',
          blocked ? 'blocked' : 'failed',
          { detail: err },
          ctx.authLabel
        );
        return errorToolResult('Failed to send WhatsApp media', err);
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
