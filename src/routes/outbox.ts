import express from 'express';
import {
  cancelOutboxItem,
  countOutbox,
  listOutbox,
  retryOutboxItem,
  summarizeOutboxItem,
  type OutboxStatus,
} from '../outbound-outbox.js';
import { getQuietHoursStatus, serializeQuietHoursStatus } from '../quiet-hours.js';
import {
  cancelReminder,
  completeReminder,
  countDueReminders,
  listReminders,
  summarizeReminder,
  type ReminderStatus,
} from '../reminders.js';

const OUTBOX_STATUSES: Array<OutboxStatus | 'all'> = [
  'pending',
  'sending',
  'sent',
  'failed',
  'cancelled',
  'all',
];
const REMINDER_STATUSES: Array<ReminderStatus | 'all' | 'active'> = [
  'pending',
  'due',
  'active',
  'done',
  'cancelled',
  'satisfied',
  'all',
];

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusOf(err: unknown): number {
  const message = messageOf(err);
  if (/not found/i.test(message)) return 404;
  if (/already sent|being sent|already done|is (pending|due|done|cancelled|satisfied)|cannot be completed/i.test(message)) {
    return 409;
  }
  return 500;
}

/**
 * Operator read/manage endpoints for the durable delivery queue and reminders.
 * GET requests need read scope; retry/cancel/complete need admin (or a browser
 * session), matching the rest of the mutating /api surface.
 */
export function registerOutboxRoutes(app: express.Express): void {
  app.get('/api/outbox', (req, res) => {
    try {
      const rawStatus =
        typeof req.query.status === 'string' && req.query.status.trim()
          ? req.query.status.trim()
          : 'all';
      if (!OUTBOX_STATUSES.includes(rawStatus as OutboxStatus | 'all')) {
        res.status(400).json({ error: `Invalid outbox status filter: ${rawStatus}` });
        return;
      }
      const accountId =
        typeof req.query.account_id === 'string' && req.query.account_id !== 'all'
          ? req.query.account_id
          : undefined;
      const limitRaw = Number(req.query.limit || 50);
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
      const items = listOutbox({
        accountId,
        status: rawStatus as OutboxStatus | 'all',
        limit,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        count: items.length,
        status_filter: rawStatus,
        counts: {
          pending: countOutbox('pending', accountId),
          sending: countOutbox('sending', accountId),
          sent: countOutbox('sent', accountId),
          failed: countOutbox('failed', accountId),
          cancelled: countOutbox('cancelled', accountId),
        },
        quiet_hours: serializeQuietHoursStatus(getQuietHoursStatus()),
        items: items.map(summarizeOutboxItem),
      });
    } catch (err) {
      res.status(500).json({ error: messageOf(err) });
    }
  });

  app.post('/api/outbox/:id/retry', (req, res) => {
    try {
      const item = retryOutboxItem(req.params.id);
      res.json({ status: 'retry_scheduled', item: summarizeOutboxItem(item) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });

  app.post('/api/outbox/:id/cancel', (req, res) => {
    try {
      const item = cancelOutboxItem(req.params.id);
      res.json({ status: 'cancelled', item: summarizeOutboxItem(item) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });

  app.get('/api/reminders', (req, res) => {
    try {
      const rawStatus =
        typeof req.query.status === 'string' && req.query.status.trim()
          ? req.query.status.trim()
          : 'all';
      if (!REMINDER_STATUSES.includes(rawStatus as ReminderStatus | 'all' | 'active')) {
        res.status(400).json({ error: `Invalid reminder status filter: ${rawStatus}` });
        return;
      }
      const accountId =
        typeof req.query.account_id === 'string' && req.query.account_id !== 'all'
          ? req.query.account_id
          : undefined;
      const limitRaw = Number(req.query.limit || 50);
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
      const reminders = listReminders({
        accountId,
        status: rawStatus as ReminderStatus | 'all' | 'active',
        limit,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        count: reminders.length,
        status_filter: rawStatus,
        due_count: countDueReminders(accountId),
        reminders: reminders.map(summarizeReminder),
      });
    } catch (err) {
      res.status(500).json({ error: messageOf(err) });
    }
  });

  app.post('/api/reminders/:id/complete', (req, res) => {
    try {
      const reminder = completeReminder(req.params.id);
      res.json({ status: 'done', reminder: summarizeReminder(reminder) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });

  app.post('/api/reminders/:id/cancel', (req, res) => {
    try {
      const reminder = cancelReminder(req.params.id);
      res.json({ status: 'cancelled', reminder: summarizeReminder(reminder) });
    } catch (err) {
      res.status(statusOf(err)).json({ error: messageOf(err) });
    }
  });
}
