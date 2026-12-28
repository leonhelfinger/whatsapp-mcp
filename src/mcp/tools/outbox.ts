import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizePhoneNumber } from '../../db/index.js';
import { recordOutboundAudit } from '../../outbound-controls.js';
import {
  cancelOutboxItem,
  countOutbox,
  enqueueOutbox,
  listOutbox,
  retryOutboxItem,
  summarizeOutboxItem,
  type OutboxStatus,
} from '../../outbound-outbox.js';
import { getQuietHoursStatus, serializeQuietHoursStatus } from '../../quiet-hours.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const OUTBOX_STATUSES = ['pending', 'sending', 'sent', 'failed', 'cancelled', 'all'] as const;
const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

function parseScheduleTime(
  sendAt: string | number | undefined,
  inMinutes: number | undefined,
  now: number
): number {
  if (sendAt !== undefined && inMinutes !== undefined) {
    throw new Error('Pass only one of send_at or in_minutes.');
  }
  if (inMinutes !== undefined) {
    if (!Number.isFinite(inMinutes) || inMinutes <= 0) {
      throw new Error('in_minutes must be a positive number.');
    }
    return now + Math.round(inMinutes * 60_000);
  }
  if (sendAt !== undefined) {
    let ms: number;
    if (typeof sendAt === 'number') {
      ms = sendAt < 1e12 ? sendAt * 1000 : sendAt;
    } else {
      ms = Date.parse(sendAt);
    }
    if (!Number.isFinite(ms)) {
      throw new Error('send_at must be an ISO date/time or a Unix timestamp in seconds or milliseconds.');
    }
    return ms;
  }
  throw new Error('Pass send_at (ISO time or Unix timestamp) or in_minutes.');
}

export function registerOutboxTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'schedule_message',
    'Schedules a WhatsApp text or media message for later. It is stored in the durable outbox and delivered by the background worker; if the target time falls in quiet hours it is moved to the next allowed time. Use list_outbox / cancel_outbox_item to manage it.',
    {
      recipient_number: z
        .string()
        .describe('Recipient phone number, group title, contact name, or JID'),
      text: z.string().optional().describe('Text to send (for a text message)'),
      media_type: z
        .enum(['image', 'video', 'audio', 'document'])
        .optional()
        .describe('Kind of media; required with source'),
      source: z
        .string()
        .optional()
        .describe('Local file path or http(s) URL for a media message'),
      caption: z.string().optional().describe('Caption for a media message'),
      file_name: z.string().optional().describe('File name shown for document attachments'),
      mimetype: z.string().optional().describe('Optional MIME type for media'),
      ptt: z.boolean().optional().describe('Send audio as a WhatsApp voice note'),
      reply_to_message_id: z
        .string()
        .optional()
        .describe('Optional message id in the same chat to quote as a reply'),
      send_at: z
        .union([z.string(), z.number()])
        .optional()
        .describe('When to send: ISO date/time or Unix timestamp (seconds or milliseconds)'),
      in_minutes: z
        .number()
        .optional()
        .describe('Alternative to send_at: send this many minutes from now'),
      account: ctx.accountParam,
    },
    async ({
      recipient_number,
      text,
      media_type,
      source,
      caption,
      file_name,
      mimetype,
      ptt,
      reply_to_message_id,
      send_at,
      in_minutes,
      account,
    }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') {
          throw new Error('schedule_message needs a specific account, not "all".');
        }
        const now = Date.now();
        const isMedia = Boolean(source);
        if (isMedia && text) {
          throw new Error('Use caption for a media message instead of text.');
        }
        if (!isMedia && media_type) {
          throw new Error('media_type requires source. Omit media_type for a text message.');
        }
        if (!isMedia && !text) {
          throw new Error('Pass text or source to schedule a message.');
        }
        const resolved = normalizePhoneNumber(recipient_number, acctId);
        if (!resolved.jid.includes('@')) {
          throw new Error(
            `Could not resolve "${recipient_number}" to a WhatsApp contact, group, phone number, or JID.`
          );
        }
        const scheduledFor = parseScheduleTime(send_at, in_minutes, now);
        if (scheduledFor < now + 5_000) {
          throw new Error('Scheduled time must be at least 5 seconds in the future.');
        }
        if (scheduledFor > now + MAX_SCHEDULE_AHEAD_MS) {
          throw new Error('Scheduled time is too far in the future (maximum 366 days).');
        }

        const quiet = getQuietHoursStatus(now);
        const item = enqueueOutbox({
          accountId: acctId,
          kind: isMedia ? 'media' : 'text',
          recipient: recipient_number,
          recipientJid: resolved.jid,
          body: isMedia ? caption ?? '' : text ?? '',
          mediaType: isMedia ? media_type ?? null : null,
          source: isMedia ? source ?? null : null,
          fileName: isMedia ? file_name ?? null : null,
          mimetype: isMedia ? mimetype ?? null : null,
          ptt: isMedia ? Boolean(ptt) : false,
          replyToMessageId: reply_to_message_id ?? null,
          reason: 'scheduled',
          scheduledFor,
          createdBy: ctx.authLabel,
          now,
        });

        try {
          recordOutboundAudit({
            accountId: acctId,
            tool: 'schedule_message',
            status: 'queued',
            recipientJid: item.recipient_jid,
            detail: `scheduled ${new Date(item.next_attempt_at).toISOString()}; outbox ${item.id}: ${
              isMedia ? `[${media_type}] ${source}` : (text || '').slice(0, 160)
            }`,
            authLabel: ctx.authLabel,
          });
        } catch {
          // Audit is best-effort.
        }

        const adjustedForQuietHours = item.next_attempt_at !== scheduledFor;
        return jsonToolResult({
          status: 'scheduled',
          outbox_id: item.id,
          account_id: item.account_id,
          recipient: item.recipient_jid,
          scheduled_for: new Date(scheduledFor).toISOString(),
          next_attempt_at: new Date(item.next_attempt_at).toISOString(),
          quiet_hours_adjusted: adjustedForQuietHours,
          quiet_hours: serializeQuietHoursStatus(quiet),
          outbox: summarizeOutboxItem(item),
          note: adjustedForQuietHours
            ? 'The requested time falls in quiet hours, so delivery is scheduled for the next allowed time.'
            : 'The message is stored durably and will be delivered by the outbox worker when due.',
        });
      } catch (err) {
        return errorToolResult('Error scheduling message', err);
      }
    }
  );

  server.tool(
    'list_outbox',
    'Lists durable outbox items: scheduled messages, quiet-hours deferred sends, retries and failed deliveries. Also reports current quiet-hours status and counts.',
    {
      status: z
        .enum(OUTBOX_STATUSES)
        .optional()
        .default('all')
        .describe('Filter by delivery status (default: all)'),
      limit: z.number().int().min(1).max(100).optional().default(20),
      account: ctx.accountParam,
    },
    async ({ status, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const accountFilter = acctId === 'all' ? undefined : acctId;
        const items = listOutbox({
          accountId: accountFilter,
          status: status as OutboxStatus | 'all',
          limit: limit || 20,
        });
        return jsonToolResult({
          count: items.length,
          status_filter: status,
          counts: {
            pending: countOutbox('pending', accountFilter),
            sending: countOutbox('sending', accountFilter),
            sent: countOutbox('sent', accountFilter),
            failed: countOutbox('failed', accountFilter),
            cancelled: countOutbox('cancelled', accountFilter),
          },
          quiet_hours: serializeQuietHoursStatus(getQuietHoursStatus()),
          items: items.map(summarizeOutboxItem),
        });
      } catch (err) {
        return errorToolResult('Error listing outbox', err);
      }
    }
  );

  server.tool(
    'retry_outbox_item',
    'Retries a failed outbox delivery now (or after quiet hours if they are active). Resets its attempt counter.',
    {
      outbox_id: z.string().describe('Outbox item id from list_outbox or a queued send response'),
    },
    async ({ outbox_id }) => {
      try {
        const item = retryOutboxItem(outbox_id);
        return jsonToolResult({
          status: 'retry_scheduled',
          item: summarizeOutboxItem(item),
        });
      } catch (err) {
        return errorToolResult('Error retrying outbox item', err);
      }
    }
  );

  server.tool(
    'cancel_outbox_item',
    'Cancels a pending or failed outbox item (scheduled message, quiet-hours deferral or retry) so it will not be sent.',
    {
      outbox_id: z.string().describe('Outbox item id to cancel'),
    },
    async ({ outbox_id }) => {
      try {
        const item = cancelOutboxItem(outbox_id);
        return jsonToolResult({
          status: 'cancelled',
          item: summarizeOutboxItem(item),
        });
      } catch (err) {
        return errorToolResult('Error cancelling outbox item', err);
      }
    }
  );
}
