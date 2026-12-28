import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizePhoneNumber } from '../../db/index.js';
import { logger } from '../../logger.js';
import {
  cancelOutboundDraft,
  createOutboundDraft,
  getOutboundDraft,
  listOutboundDrafts,
  summarizeOutboundDraft,
  updateOutboundDraft,
  type OutboundDraft,
  type OutboundDraftStatus,
} from '../../outbound-drafts.js';
import { sendOutboundDraft } from '../../outbound-draft-send.js';
import { recordOutboundAudit } from '../../outbound-controls.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const DRAFT_STATUSES = [
  'pending',
  'approved',
  'failed',
  'sent',
  'rejected',
  'cancelled',
  'expired',
  'all',
] as const;

function recordDraftAudit(
  ctx: McpToolContext,
  accountId: string | null | undefined,
  tool: string,
  status: 'sent' | 'failed' | 'blocked' | 'drafted',
  input: { recipientJid?: string | null; messageId?: string | null; detail?: string | null }
): void {
  try {
    recordOutboundAudit({
      accountId: accountId || 'unknown',
      tool,
      status,
      recipientJid: input.recipientJid ?? null,
      messageId: input.messageId ?? null,
      detail: input.detail ?? null,
      authLabel: ctx.authLabel,
    });
  } catch (err) {
    logger.warn({ err }, '[mcp] Failed to write draft audit entry');
  }
}

function resolveDraftRecipient(
  recipient: string,
  accountId: string
): { jid: string; cleanNumber: string } {
  const resolved = normalizePhoneNumber(recipient, accountId);
  if (!resolved.jid.includes('@')) {
    throw new Error(
      `Could not resolve "${recipient}" to a WhatsApp contact, group, phone number, or JID.`
    );
  }
  return resolved;
}

function resolveExistingDraft(id: string): OutboundDraft {
  const draft = getOutboundDraft(id);
  if (!draft) throw new Error(`Draft "${id}" was not found.`);
  return draft;
}

export function registerDraftTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'create_outbound_draft',
    'Creates a draft WhatsApp message or media message WITHOUT sending it. Show the draft to the user; after they approve, call send_outbound_draft with confirm: true. Drafts expire after 24h (configurable). Edits before sending are recorded as writing-style signals.',
    {
      recipient_number: z
        .string()
        .describe('Recipient phone number, group title, contact name, or JID'),
      text: z.string().optional().describe('Draft text for a text message'),
      media_type: z
        .enum(['image', 'video', 'audio', 'document'])
        .optional()
        .describe('Kind of media; required with source'),
      source: z
        .string()
        .optional()
        .describe('Local file path or http(s) URL for a media draft'),
      caption: z.string().optional().describe('Draft caption for a media message'),
      file_name: z.string().optional().describe('File name shown for document attachments'),
      mimetype: z.string().optional().describe('Optional MIME type for media'),
      ptt: z.boolean().optional().describe('Send audio as a WhatsApp voice note'),
      reply_to_message_id: z
        .string()
        .optional()
        .describe('Optional message id in the same chat to quote as a reply'),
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
      account,
    }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') {
          throw new Error('create_outbound_draft needs a specific account, not "all".');
        }
        const isMedia = Boolean(source);
        if (isMedia && text) {
          throw new Error('Use caption for a media draft instead of text.');
        }
        if (!isMedia && media_type) {
          throw new Error('media_type requires source. Omit media_type for a text draft.');
        }
        const resolved = resolveDraftRecipient(recipient_number, acctId);
        const draft = createOutboundDraft({
          accountId: acctId,
          recipient: recipient_number,
          recipientJid: resolved.jid,
          kind: isMedia ? 'media' : 'text',
          body: isMedia ? caption ?? '' : text ?? '',
          mediaType: isMedia ? media_type ?? null : null,
          source: isMedia ? source ?? null : null,
          fileName: isMedia ? file_name ?? null : null,
          mimetype: isMedia ? mimetype ?? null : null,
          ptt: isMedia ? Boolean(ptt) : false,
          replyToMessageId: reply_to_message_id ?? null,
          createdBy: ctx.authLabel,
        });
        recordDraftAudit(ctx, acctId, 'create_outbound_draft', 'drafted', {
          recipientJid: draft.recipient_jid,
          detail: `draft ${draft.id}: ${(draft.body || `[${draft.media_type}]`).slice(0, 200)}`,
        });
        return jsonToolResult({
          status: 'draft_created',
          sent: false,
          draft: summarizeOutboundDraft(draft),
          next_step:
            'Show this draft to the user. Only after the user approves, call send_outbound_draft with confirm: true (or approve it in the CRM Outbox).',
        });
      } catch (err) {
        return errorToolResult('Error creating outbound draft', err);
      }
    }
  );

  server.tool(
    'get_outbound_draft',
    'Returns one outbound draft by id, including its status, content and any edit history.',
    {
      draft_id: z.string().describe('Draft id returned by create_outbound_draft'),
    },
    async ({ draft_id }) => {
      try {
        const draft = resolveExistingDraft(draft_id);
        return jsonToolResult({ draft: summarizeOutboundDraft(draft) });
      } catch (err) {
        return errorToolResult('Error reading outbound draft', err);
      }
    }
  );

  server.tool(
    'list_outbound_drafts',
    'Lists outbound drafts (pending by default) so an agent or operator can review what is waiting for approval or was recently sent.',
    {
      status: z
        .enum(DRAFT_STATUSES)
        .optional()
        .default('pending')
        .describe('Draft status filter (default: pending; use all to list every status)'),
      limit: z.number().int().min(1).max(100).optional().default(20),
      account: ctx.accountParam,
    },
    async ({ status, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const drafts = listOutboundDrafts({
          accountId: acctId === 'all' ? undefined : acctId,
          status: status as OutboundDraftStatus | 'all',
          limit: limit || 20,
        });
        return jsonToolResult({
          count: drafts.length,
          status_filter: status,
          drafts: drafts.map(summarizeOutboundDraft),
        });
      } catch (err) {
        return errorToolResult('Error listing outbound drafts', err);
      }
    }
  );

  server.tool(
    'update_outbound_draft',
    'Edits a pending draft (text, caption, or recipient) without sending it. The original draft text is kept so the human edit can later be used as a writing-style signal.',
    {
      draft_id: z.string().describe('Draft id to edit'),
      text: z.string().optional().describe('Replacement text for a text draft'),
      caption: z.string().optional().describe('Replacement caption for a media draft'),
      recipient_number: z
        .string()
        .optional()
        .describe('Optional replacement recipient (phone number, group title, contact name, or JID)'),
      account: ctx.accountParam,
    },
    async ({ draft_id, text, caption, recipient_number, account }) => {
      try {
        const draft = resolveExistingDraft(draft_id);
        const acctId =
          draft.account_id ||
          (ctx.resolveAcct(account) === 'all' ? undefined : ctx.resolveAcct(account));
        if (!acctId) throw new Error('Could not determine the draft account.');
        if (text !== undefined && caption !== undefined) {
          throw new Error('Pass only one of text (text drafts) or caption (media drafts).');
        }
        if (draft.kind === 'text' && caption !== undefined) {
          throw new Error('This is a text draft; use text instead of caption.');
        }
        if (draft.kind === 'media' && text !== undefined) {
          throw new Error('This is a media draft; use caption instead of text.');
        }
        const bodyPatch =
          draft.kind === 'text' ? text : caption;
        const recipientPatch = recipient_number
          ? resolveDraftRecipient(recipient_number, acctId)
          : null;
        const updated = updateOutboundDraft(draft.id, {
          ...(bodyPatch !== undefined ? { body: bodyPatch } : {}),
          ...(recipient_number && recipientPatch
            ? { recipient: recipient_number, recipientJid: recipientPatch.jid }
            : {}),
        });
        return jsonToolResult({
          status: 'draft_updated',
          sent: false,
          draft: summarizeOutboundDraft(updated),
        });
      } catch (err) {
        return errorToolResult('Error updating outbound draft', err);
      }
    }
  );

  server.tool(
    'cancel_outbound_draft',
    'Cancels a pending outbound draft so it can no longer be sent.',
    {
      draft_id: z.string().describe('Draft id to cancel'),
    },
    async ({ draft_id }) => {
      try {
        const draft = cancelOutboundDraft(draft_id);
        return jsonToolResult({ status: 'draft_cancelled', draft: summarizeOutboundDraft(draft) });
      } catch (err) {
        return errorToolResult('Error cancelling outbound draft', err);
      }
    }
  );

  server.tool(
    'send_outbound_draft',
    'Sends an approved outbound draft. Requires confirm: true for pending drafts; pass text/caption to send an edited version (the edit is recorded as a style signal). Without confirm: true this returns a confirmation preview and sends nothing.',
    {
      draft_id: z.string().describe('Draft id to send'),
      confirm: z
        .boolean()
        .optional()
        .default(false)
        .describe('Must be true (after the user approves) to actually send'),
      text: z.string().optional().describe('Optional edited text for a text draft'),
      caption: z.string().optional().describe('Optional edited caption for a media draft'),
      force_now: z
        .boolean()
        .optional()
        .describe('Admin-only: send immediately even during quiet hours'),
    },
    async ({ draft_id, confirm, text, caption, force_now }) => {
      try {
        if (force_now === true && !ctx.authScopes.includes('admin')) {
          throw new Error('force_now requires the admin scope.');
        }
        const draft = resolveExistingDraft(draft_id);
        if (text !== undefined && caption !== undefined) {
          throw new Error('Pass only one of text (text drafts) or caption (media drafts).');
        }
        if (draft.kind === 'text' && caption !== undefined) {
          throw new Error('This is a text draft; use text instead of caption.');
        }
        if (draft.kind === 'media' && text !== undefined) {
          throw new Error('This is a media draft; use caption instead of text.');
        }
        const override = draft.kind === 'text' ? text : caption;
        const outcome = await sendOutboundDraft({
          draftId: draft.id,
          actor: ctx.authLabel,
          confirm: confirm === true,
          bodyOverride: override ?? null,
          forceNow: force_now === true,
        });
        if (outcome.kind === 'confirmation_required') {
          return jsonToolResult({
            status: 'confirmation_required',
            sent: false,
            draft: outcome.preview,
            message:
              'Nothing was sent. Show this draft to the user; only after they approve, call send_outbound_draft again with confirm: true.',
          });
        }
        if (outcome.kind === 'queued') {
          return jsonToolResult({
            status: 'queued',
            sent: false,
            draft_id: outcome.draft.id,
            draft: summarizeOutboundDraft(outcome.draft),
            outbox_id: outcome.outbox.id,
            scheduled_for: new Date(outcome.outbox.next_attempt_at).toISOString(),
            quiet_hours: outcome.quietHours,
            message:
              'Quiet hours are active. The approved draft is queued in the outbox and will send automatically after quiet hours end.',
          });
        }
        return jsonToolResult(outcome.result);
      } catch (err) {
        return errorToolResult('Failed to send outbound draft', err);
      }
    }
  );
}
