import express from 'express';
import { normalizePhoneNumber, resolveAccountIdFromDb } from '../db/index.js';
import {
  indexSemanticMemory,
  semanticMemoryStats,
  semanticSearch,
  type SemanticKind,
} from '../semantic-memory.js';

function accountFrom(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() === 'all') return undefined;
  return resolveAccountIdFromDb(raw.trim());
}

function chatFrom(raw: unknown, accountId?: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const resolved = normalizePhoneNumber(raw.trim(), accountId || 'default');
  if (!resolved.jid.includes('@')) throw new Error(`Could not resolve chat "${raw}".`);
  return resolved.jid;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Semantic memory search (read) and index/status endpoints. */
export function registerSemanticRoutes(app: express.Express): void {
  app.get('/api/semantic/status', (req, res) => {
    try {
      const accountId = accountFrom(req.query.account_id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(semanticMemoryStats(accountId));
    } catch (err) {
      res.status(500).json({ error: messageOf(err) });
    }
  });

  app.get('/api/semantic/search', async (req, res) => {
    try {
      const query = typeof req.query.q === 'string' ? req.query.q : '';
      if (!query.trim()) {
        res.status(400).json({ error: 'Query parameter q is required.' });
        return;
      }
      const accountId = accountFrom(req.query.account_id);
      const chatJid = chatFrom(req.query.chat, accountId);
      const limitRaw = Number(req.query.limit ?? 10);
      const minScoreRaw = req.query.min_score === undefined ? 0.08 : Number(req.query.min_score);
      const kindRaw = typeof req.query.kind === 'string' ? req.query.kind.trim() : '';
      let kinds: SemanticKind[] | undefined;
      if (kindRaw === 'message' || kindRaw === 'memory') kinds = [kindRaw];
      else if (kindRaw && kindRaw !== 'all') {
        res.status(400).json({ error: 'kind must be message, memory or all.' });
        return;
      }
      const result = await semanticSearch({
        query,
        limit: Number.isFinite(limitRaw) ? limitRaw : 10,
        accountId,
        chatJid,
        kinds,
        minScore: Number.isFinite(minScoreRaw) ? minScoreRaw : 0.08,
        ensureIndex: req.query.auto_index !== 'false',
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: messageOf(err) });
    }
  });

  app.post('/api/semantic/index', express.json({ limit: '32kb' }), async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const accountId = accountFrom(body.account_id ?? body.account);
      const chatJid = chatFrom(body.chat, accountId);
      const limitRaw = Number(body.limit ?? 1000);
      const indexed = await indexSemanticMemory({
        accountId,
        chatJid,
        limit: Number.isFinite(limitRaw) ? limitRaw : 1000,
        force: body.force === true,
      });
      res.json({ status: 'indexed', ...indexed, stats: semanticMemoryStats(accountId) });
    } catch (err) {
      res.status(500).json({ error: messageOf(err) });
    }
  });
}
