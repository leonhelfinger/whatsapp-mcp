import express from 'express';
import { updateAccountRecord } from '../db/index.js';
import {
  createWhatsAppAccount,
  getWhatsAppStatus,
  listWhatsAppAccountStatuses,
  reconnectWhatsAppAccount,
  removeWhatsAppAccount,
  renderQrSvg,
} from '../whatsapp/index.js';

export interface AccountRouteOptions {
  /** Override for tests: resolve the current pairing QR payload for an account id. */
  getCurrentQr?: (accountId: string) => string | null;
}

/** Public account shape: never send the raw pairing payload to API clients. */
function presentAccountStatus(status: ReturnType<typeof listWhatsAppAccountStatuses>[number]) {
  return {
    accountId: status.accountId,
    label: status.label,
    isPrimary: status.isPrimary,
    connected: status.connected,
    state: status.state,
    userJid: status.userJid,
    userName: status.userName,
    phoneNumber: status.phoneNumber,
    lastConnectedTime: status.lastConnectedTime,
    has_pending_qr: Boolean(status.qrCode),
  };
}

export function registerAccountRoutes(
  app: express.Express,
  options: AccountRouteOptions = {}
): void {
  const readCurrentQr =
    options.getCurrentQr ??
    ((accountId: string) =>
      listWhatsAppAccountStatuses().find((account) => account.accountId === accountId)?.qrCode ?? null);

  app.get('/api/accounts', (_req, res) => {
    try {
      const accounts = listWhatsAppAccountStatuses();
      res.json({ count: accounts.length, accounts: accounts.map(presentAccountStatus) });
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

  // Local QR rendering: pairing payloads never go to a third-party image host.
  // Mounted before the generic account routes; authenticated with the rest of /api/*.
  app.get('/api/accounts/:id/qr.svg', (req, res) => {
    try {
      const id = decodeURIComponent(req.params.id);
      const payload = readCurrentQr(id);
      if (!payload) {
        res.status(404).json({ error: 'No pairing QR is available for this account.' });
        return;
      }
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(renderQrSvg(payload));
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
