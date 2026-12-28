import express from 'express';
import { normalizePhoneNumber } from '../db/index.js';
import {
  approveOutboundDraft,
  cancelOutboundDraft,
  countOutboundDrafts,
  getOutboundDraft,
  listOutboundDrafts,
  rejectOutboundDraft,
  summarizeOutboundDraft,
  updateOutboundDraft,
  type OutboundDraftStatus,
} from '../outbound-drafts.js';
import { sendOutboundDraft } from '../outbound-draft-send.js';
import { logger } from '../logger.js';

const DRAFT_STATUSES: Array<OutboundDraftStatus | 'all'> = [
  'pending',
  'approved',
  'failed',
  'sent',
  'rejected',
  'cancelled',
  'expired',
  'all',
];

function actorOf(res: express.Response): string {
  const auth = res.locals.auth as { label?: string } | undefined;
  return auth?.label || 'crm-session';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorStatus(err: unknown): number {
  const message = errorMessage(err);
  if (/not found/i.test(message)) return 404;
  if (
    /was already sent|is (pending|approved|failed|sent|cancelled|rejected|expired) and|can no longer be|cannot be approved|is missing its|needs non-empty|must be one of/i.test(
      message
    )
  ) {
    return 409;
  }
  return 502;
}

/**
 * Human approval surface for MCP outbound drafts.
 *
 * GET is protected by the scoped read permission; approve/reject/edit/send
 * require admin (browser session or admin API key) through the shared /api
 * middleware. Agents can create drafts via MCP but cannot approve them here.
 */
export function registerOutboundDraftRoutes(app: express.Express): void {
  app.get('/api/outbound/drafts', (req, res) => {
    try {
      const rawStatus =
        typeof req.query.status === 'string' && req.query.status.trim()
          ? req.query.status.trim()
          : 'pending';
      if (!DRAFT_STATUSES.includes(rawStatus as OutboundDraftStatus | 'all')) {
        res.status(400).json({ error: `Invalid status filter: ${rawStatus}` });
        return;
      }
      const accountId =
        typeof req.query.account_id === 'string' ? req.query.account_id : undefined;
      const limitRaw = Number(req.query.limit || 50);
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
      const drafts = listOutboundDrafts({
        accountId,
        status: rawStatus as OutboundDraftStatus | 'all',
        limit,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        count: drafts.length,
        pending_count: countOutboundDrafts('pending', accountId),
        status_filter: rawStatus,
        drafts: drafts.map(summarizeOutboundDraft),
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  app.get('/api/outbound/drafts/:id', (req, res) => {
    try {
      const draft = getOutboundDraft(req.params.id);
      if (!draft) {
        res.status(404).json({ error: 'Draft not found' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ draft: summarizeOutboundDraft(draft) });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  app.patch(
    '/api/outbound/drafts/:id',
    express.json({ limit: '64kb' }),
    (req, res) => {
      try {
        const draft = getOutboundDraft(req.params.id);
        if (!draft) {
          res.status(404).json({ error: 'Draft not found' });
          return;
        }
        const body = (req.body || {}) as {
          text?: unknown;
          caption?: unknown;
          recipient?: unknown;
        };
        if (draft.kind === 'text' && body.caption !== undefined) {
          res.status(400).json({ error: 'This is a text draft; use text instead of caption.' });
          return;
        }
        if (draft.kind === 'media' && body.text !== undefined) {
          res.status(400).json({ error: 'This is a media draft; use caption instead of text.' });
          return;
        }
        const nextBody = draft.kind === 'text' ? body.text : body.caption;
        if (nextBody !== undefined && typeof nextBody !== 'string') {
          res.status(400).json({ error: 'The draft body must be a string.' });
          return;
        }
        const patch: { body?: string | null; recipient?: string; recipientJid?: string | null } = {};
        if (nextBody !== undefined) patch.body = nextBody;
        if (typeof body.recipient === 'string' && body.recipient.trim()) {
          const resolved = normalizePhoneNumber(body.recipient.trim(), draft.account_id);
          if (!resolved.jid.includes('@')) {
            res.status(400).json({ error: `Could not resolve recipient "${body.recipient}".` });
            return;
          }
          patch.recipient = body.recipient.trim();
          patch.recipientJid = resolved.jid;
        }
        const updated = updateOutboundDraft(draft.id, patch);
        res.json({ status: 'draft_updated', draft: summarizeOutboundDraft(updated) });
      } catch (err) {
        res.status(errorStatus(err)).json({ error: errorMessage(err) });
      }
    }
  );

  app.post(
    '/api/outbound/drafts/:id/approve',
    express.json({ limit: '64kb' }),
    async (req, res) => {
      const actor = actorOf(res);
      try {
        const sendNow = Boolean((req.body || {}).send);
        const draft = approveOutboundDraft(req.params.id, actor);
        if (!sendNow) {
          res.json({ status: 'approved', draft: summarizeOutboundDraft(draft) });
          return;
        }
        const outcome = await sendOutboundDraft({
          draftId: draft.id,
          actor,
          approvedByCrm: true,
          tool: 'crm_approve_outbound_draft',
        });
        if (outcome.kind === 'sent') {
          res.json({ status: 'sent', draft: summarizeOutboundDraft(outcome.draft), result: outcome.result });
          return;
        }
        if (outcome.kind === 'queued') {
          res.json({
            status: 'queued',
            draft: summarizeOutboundDraft(outcome.draft),
            outbox_id: outcome.outbox.id,
            scheduled_for: new Date(outcome.outbox.next_attempt_at).toISOString(),
            quiet_hours: outcome.quietHours,
          });
          return;
        }
        res.json({ status: 'confirmation_required', draft: outcome.preview });
      } catch (err) {
        logger.warn({ err, draftId: req.params.id }, '[outbound] CRM approve/send failed');
        const latest = getOutboundDraft(req.params.id);
        res.status(errorStatus(err)).json({
          error: errorMessage(err),
          draft: latest ? summarizeOutboundDraft(latest) : null,
        });
      }
    }
  );

  app.post('/api/outbound/drafts/:id/send', async (req, res) => {
    const actor = actorOf(res);
    try {
      const draft = getOutboundDraft(req.params.id);
      if (!draft) {
        res.status(404).json({ error: 'Draft not found' });
        return;
      }
      if (draft.status !== 'approved') {
        res.status(409).json({
          error: 'Approve the draft before sending it.',
          draft: summarizeOutboundDraft(draft),
        });
        return;
      }
      const outcome = await sendOutboundDraft({
        draftId: draft.id,
        actor,
        approvedByCrm: true,
        tool: 'crm_send_outbound_draft',
      });
      if (outcome.kind === 'sent') {
        res.json({ status: 'sent', draft: summarizeOutboundDraft(outcome.draft), result: outcome.result });
        return;
      }
      if (outcome.kind === 'queued') {
        res.json({
          status: 'queued',
          draft: summarizeOutboundDraft(outcome.draft),
          outbox_id: outcome.outbox.id,
          scheduled_for: new Date(outcome.outbox.next_attempt_at).toISOString(),
          quiet_hours: outcome.quietHours,
        });
        return;
      }
      res.json({ status: 'confirmation_required', draft: outcome.preview });
    } catch (err) {
      logger.warn({ err, draftId: req.params.id }, '[outbound] CRM send failed');
      const latest = getOutboundDraft(req.params.id);
      res.status(errorStatus(err)).json({
        error: errorMessage(err),
        draft: latest ? summarizeOutboundDraft(latest) : null,
      });
    }
  });

  app.post(
    '/api/outbound/drafts/:id/reject',
    express.json({ limit: '64kb' }),
    (req, res) => {
      try {
        const reason =
          typeof (req.body || {}).reason === 'string' ? (req.body || {}).reason : null;
        const draft = rejectOutboundDraft(req.params.id, actorOf(res), reason);
        res.json({ status: 'rejected', draft: summarizeOutboundDraft(draft) });
      } catch (err) {
        res.status(errorStatus(err)).json({ error: errorMessage(err) });
      }
    }
  );

  app.post('/api/outbound/drafts/:id/cancel', (req, res) => {
    try {
      const draft = cancelOutboundDraft(req.params.id);
      res.json({ status: 'cancelled', draft: summarizeOutboundDraft(draft) });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: errorMessage(err) });
    }
  });
}
