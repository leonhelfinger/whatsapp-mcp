import { logger } from './logger.js';
import { markProfileRefreshedAfterReply } from './profiles/index.js';
import { recordOutboundAudit } from './outbound-controls.js';
import {
  approveOutboundDraft,
  getOutboundDraft,
  markOutboundDraftFailed,
  markOutboundDraftSent,
  summarizeOutboundDraft,
  updateOutboundDraft,
  type OutboundDraft,
} from './outbound-drafts.js';
import { enqueueOutbox, type OutboxItem } from './outbound-outbox.js';
import { getQuietHoursStatus, serializeQuietHoursStatus } from './quiet-hours.js';
import { sendWhatsAppMedia, sendWhatsAppMessage } from './whatsapp/index.js';

export interface SendOutboundDraftOptions {
  draftId: string;
  /** Auth label or 'crm-session', recorded in the audit trail. */
  actor: string;
  /** Audit tool name (default send_outbound_draft). */
  tool?: string;
  /** Explicit agent confirmation. */
  confirm?: boolean;
  /** True when a human approved/sent the draft through the CRM (or the approval was recorded there). */
  approvedByCrm?: boolean;
  /** Edited text (text drafts) or caption (media drafts) to persist before sending. */
  bodyOverride?: string | null;
  /** Test seam: override the WhatsApp send functions. */
  sendText?: typeof sendWhatsAppMessage;
  sendMedia?: typeof sendWhatsAppMedia;
  /** Admin override: send immediately even during quiet hours. */
  forceNow?: boolean;
}

export type SendOutboundDraftOutcome =
  | {
      kind: 'confirmation_required';
      draft: OutboundDraft;
      preview: ReturnType<typeof summarizeOutboundDraft>;
    }
  | {
      kind: 'queued';
      draft: OutboundDraft;
      outbox: OutboxItem;
      quietHours: ReturnType<typeof serializeQuietHoursStatus>;
    }
  | { kind: 'sent'; draft: OutboundDraft; result: Record<string, unknown> };

/**
 * Shared send path for drafts, used by both the MCP tool and the CRM API.
 *
 * Without `confirm: true` (or a recorded human approval) nothing is sent and a
 * preview is returned. A failed send marks the draft failed and writes an
 * audit entry, then rethrows so callers can surface the error.
 */
export async function sendOutboundDraft(
  options: SendOutboundDraftOptions
): Promise<SendOutboundDraftOutcome> {
  const tool = options.tool ?? 'send_outbound_draft';
  const sendText = options.sendText ?? sendWhatsAppMessage;
  const sendMedia = options.sendMedia ?? sendWhatsAppMedia;
  let draft = getOutboundDraft(options.draftId);
  if (!draft) throw new Error(`Draft "${options.draftId}" was not found.`);
  if (draft.status === 'sent') {
    throw new Error(
      `Draft "${draft.id}" was already sent as message ${draft.sent_message_id}.`
    );
  }
  if (draft.status === 'cancelled' || draft.status === 'rejected' || draft.status === 'expired') {
    throw new Error(`Draft "${draft.id}" is ${draft.status} and cannot be sent. Create a new draft.`);
  }

  const override = options.bodyOverride ?? null;
  const approved = Boolean(
    options.approvedByCrm || (draft.status === 'approved' && draft.approved_by)
  );
  if (options.confirm !== true && !approved) {
    const previewBody = override !== null ? override : draft.final_body;
    const previewDraft: OutboundDraft = {
      ...draft,
      body: draft.kind === 'media' ? previewBody || null : previewBody,
      final_body: previewBody,
      edited: previewBody !== draft.original_body,
    };
    return {
      kind: 'confirmation_required',
      draft: previewDraft,
      preview: summarizeOutboundDraft(previewDraft),
    };
  }

  if (override !== null) {
    if (draft.kind === 'text' && !override.trim()) {
      throw new Error('A text draft needs non-empty text.');
    }
    draft = updateOutboundDraft(draft.id, { body: override });
  }

  const now = Date.now();
  const quiet = getQuietHoursStatus(now);
  if (quiet.active && options.forceNow !== true) {
    draft = approveOutboundDraft(draft.id, options.actor, now);
    const outbox = enqueueOutbox({
      accountId: draft.account_id,
      kind: draft.kind,
      recipient: draft.recipient_jid || draft.recipient,
      recipientJid: draft.recipient_jid,
      body: draft.body ?? '',
      mediaType: draft.media_type,
      source: draft.source,
      fileName: draft.file_name,
      mimetype: draft.mimetype,
      ptt: draft.ptt,
      replyToMessageId: draft.reply_to_message_id,
      draftId: draft.id,
      reason: 'quiet_hours',
      createdBy: options.actor,
      now,
    });
    recordOutboundAudit({
      accountId: draft.account_id,
      tool,
      status: 'queued',
      recipientJid: draft.recipient_jid,
      detail: `draft ${draft.id} approved; queued for quiet hours; outbox ${outbox.id}`,
      authLabel: options.actor,
    });
    return {
      kind: 'queued',
      draft,
      outbox,
      quietHours: serializeQuietHoursStatus(quiet),
    };
  }

  try {
    if (draft.kind === 'text') {
      const result = await sendText(
        draft.recipient_jid || draft.recipient,
        draft.body || '',
        draft.account_id,
        draft.reply_to_message_id || undefined
      );
      const updated = markOutboundDraftSent(draft.id, {
        accountId: result.accountId,
        messageId: result.messageId,
        finalBody: draft.final_body,
      });
      recordOutboundAudit({
        accountId: result.accountId,
        tool,
        status: 'sent',
        recipientJid: result.recipient,
        messageId: result.messageId,
        detail: `draft ${draft.id}${updated.edited ? ' (edited)' : ''}: ${(draft.final_body || '').slice(0, 200)}`,
        authLabel: options.actor,
      });
      let profileRefreshed = false;
      try {
        profileRefreshed = Boolean(
          markProfileRefreshedAfterReply(result.accountId, result.recipient)
        );
      } catch (err) {
        logger.warn({ err }, '[outbound] Failed to auto-refresh profile after draft reply');
      }
      return {
        kind: 'sent',
        draft: updated,
        result: {
          status: 'sent',
          draft_id: draft.id,
          draft: summarizeOutboundDraft(updated),
          approved_by: draft.approved_by,
          delivery_state: 'sent',
          profile_refreshed: profileRefreshed,
          account_id: result.accountId,
          message_id: result.messageId,
          recipient: result.recipient,
          reply_to_message_id: result.replyToMessageId,
          timestamp: new Date(result.timestamp).toISOString(),
        },
      };
    }

    if (!draft.source || !draft.media_type) {
      throw new Error('Media draft is missing its source or media_type.');
    }
    const result = await sendMedia({
      recipientIdentifier: draft.recipient_jid || draft.recipient,
      mediaType: draft.media_type,
      source: draft.source,
      caption: draft.body ?? undefined,
      fileName: draft.file_name ?? undefined,
      mimetype: draft.mimetype ?? undefined,
      ptt: draft.ptt || undefined,
      replyToMessageId: draft.reply_to_message_id ?? undefined,
      accountIdentifier: draft.account_id,
    });
    const updated = markOutboundDraftSent(draft.id, {
      accountId: result.accountId,
      messageId: result.messageId,
      finalBody: draft.final_body,
    });
    recordOutboundAudit({
      accountId: result.accountId,
      tool,
      status: 'sent',
      recipientJid: result.recipient,
      messageId: result.messageId,
      detail: `draft ${draft.id}${updated.edited ? ' (edited caption)' : ''}: [${result.mediaType}] ${result.fileName}`,
      authLabel: options.actor,
    });
    let profileRefreshed = false;
    try {
      profileRefreshed = Boolean(
        markProfileRefreshedAfterReply(result.accountId, result.recipient)
      );
    } catch (err) {
      logger.warn({ err }, '[outbound] Failed to auto-refresh profile after draft media reply');
    }
    return {
      kind: 'sent',
      draft: updated,
      result: {
        status: 'sent',
        draft_id: draft.id,
        draft: summarizeOutboundDraft(updated),
        approved_by: draft.approved_by,
        delivery_state: 'sent',
        profile_refreshed: profileRefreshed,
        account_id: result.accountId,
        message_id: result.messageId,
        recipient: result.recipient,
        media_type: result.mediaType,
        mimetype: result.mimetype,
        file_size: result.fileSize,
        file_name: result.fileName,
        reply_to_message_id: result.replyToMessageId,
        timestamp: new Date(result.timestamp).toISOString(),
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      markOutboundDraftFailed(draft.id, message);
    } catch {
      // Best-effort: keep the original send error.
    }
    recordOutboundAudit({
      accountId: draft.account_id,
      tool,
      status: /opted out/i.test(message) ? 'blocked' : 'failed',
      recipientJid: draft.recipient_jid,
      detail: `draft ${draft.id}: ${message}`,
      authLabel: options.actor,
    });
    throw err instanceof Error ? err : new Error(message);
  }
}
