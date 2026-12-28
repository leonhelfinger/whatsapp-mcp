import express from 'express';
import { getAnalytics } from '../analytics.js';
import { resolveAccountIdFromDb } from '../db/index.js';

export function registerAnalyticsRoutes(app: express.Express): void {
  app.get('/api/analytics', (req, res) => {
    try {
      const daysRaw = Number(req.query.days ?? 30);
      const days = Number.isFinite(daysRaw) ? daysRaw : 30;
      const rawAccount =
        typeof req.query.account_id === 'string' ? req.query.account_id.trim() : '';
      const accountId =
        rawAccount && rawAccount !== 'all' ? resolveAccountIdFromDb(rawAccount) : undefined;
      res.setHeader('Cache-Control', 'no-store');
      res.json(getAnalytics({ days, accountId }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
