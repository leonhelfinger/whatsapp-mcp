import express from 'express';
import { updateAccountRecord } from '../db/index.js';
import {
  createWhatsAppAccount,
  getWhatsAppStatus,
  listWhatsAppAccountStatuses,
  reconnectWhatsAppAccount,
  removeWhatsAppAccount,
} from '../whatsapp/index.js';

export function registerAccountRoutes(app: express.Express): void {
  app.get('/api/accounts', (_req, res) => {
    try {
      const accounts = listWhatsAppAccountStatuses();
      res.json({ count: accounts.length, accounts });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/accounts', express.json(), async (req, res) => {
    try {
      const label = String(req.body?.label || '').trim();
      if (!label) {
        res.status(400).json({ error: 'Account label is required (e.g. "Work", "Personal 2")' });
        return;
      }
      const { account, status } = await createWhatsAppAccount(label);
      res.status(201).json({ status: 'created', account, live: status });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/accounts/:id', express.json(), (req, res) => {
    try {
      const id = decodeURIComponent(req.params.id);
      const patch: { label?: string; is_primary?: boolean } = {};
      if (typeof req.body?.label === 'string' && req.body.label.trim()) {
        patch.label = req.body.label.trim();
      }
      if (req.body?.is_primary !== undefined) {
        patch.is_primary = Boolean(req.body.is_primary);
      }
      const updated = updateAccountRecord(id, patch);
      if (!updated) {
        res.status(404).json({ error: 'Account not found' });
        return;
      }
      res.json({ status: 'updated', account: updated, live: getWhatsAppStatus(id) });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/accounts/:id/reconnect', async (req, res) => {
    try {
      const id = decodeURIComponent(req.params.id);
      const live = await reconnectWhatsAppAccount(id);
      res.json({ status: 'reconnecting', live });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/accounts/:id', async (req, res) => {
    try {
      const id = decodeURIComponent(req.params.id);
      const result = await removeWhatsAppAccount(id);
      res.json({ status: 'deleted', ...result });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
