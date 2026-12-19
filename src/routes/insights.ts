import express from 'express';
import { getDatabase, searchMessages } from '../db/index.js';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'about', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have',
  'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'that', 'the', 'their',
  'them', 'there', 'these', 'they', 'this', 'to', 'was', 'we', 'were', 'what', 'when', 'where',
  'which', 'who', 'why', 'will', 'with', 'you', 'your',
]);

/** Real MCP tools registered in src/mcp/tools (used only for the status header). */
const MCP_TOOL_COUNT = 23;
const MCP_CLIENT_COUNT = 3;

function searchableQuery(raw: string): string {
  const tokens = raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const meaningful = tokens.filter((token) => token.length > 1 && !STOP_WORDS.has(token));
  return meaningful.slice(0, 5).join(' ');
}

/**
 * Small search endpoint for the Raylight command palette. It wraps the same
 * FTS5-backed search used by the MCP search_messages tool, but drops natural
 * language stop words so "who did I talk to about the hut week?" still finds
 * the matching messages.
 */
export function registerInsightRoutes(app: express.Express): void {
  app.get('/api/search', (req, res) => {
    try {
      const raw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const accountId = typeof req.query.account_id === 'string' ? req.query.account_id : undefined;
      if (!raw) {
        res.json({ query: '', count: 0, messages: [] });
        return;
      }
      const cooked = searchableQuery(raw) || raw;
      let rows = searchMessages(cooked, 24, accountId);
      if (rows.length === 0) {
        const tokens = (raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(
          (token) => token.length > 2 && !STOP_WORDS.has(token)
        );
        if (tokens.length > 1) {
          const seen = new Set<string>();
          rows = [];
          for (const token of tokens.slice(0, 4)) {
            for (const row of searchMessages(token, 6, accountId)) {
              if (!seen.has(row.id)) {
                seen.add(row.id);
                rows.push(row);
              }
            }
          }
          rows.sort((a, b) => Number(b.timestamp) - Number(a.timestamp));
          rows = rows.slice(0, 24);
        }
      }
      res.json({
        query: raw,
        count: rows.length,
        messages: rows.map((row) => ({
          id: row.id,
          account_id: row.account_id,
          chat_jid: row.chat_jid,
          chat_name: row.chat_name,
          sender_name: row.sender_name,
          text: row.text,
          timestamp: Number(row.timestamp),
          from_me: Boolean(row.from_me),
          is_group: Boolean(row.is_group),
        })),
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/mcp/status', (req, res) => {
    try {
      const db = getDatabase();
      const countRow = db.prepare('SELECT COUNT(*) AS count FROM whatsapp_accounts').get() as
        | { count: number }
        | undefined;
      const host = req.get('host') || 'localhost:8787';
      const proto = req.protocol || 'http';
      res.json({
        status: 'listening',
        tool_count: MCP_TOOL_COUNT,
        client_count: MCP_CLIENT_COUNT,
        accounts: Number(countRow?.count) || 0,
        endpoint: `${proto}://${host}/mcp`,
        sse_endpoint: `${proto}://${host}/sse`,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
