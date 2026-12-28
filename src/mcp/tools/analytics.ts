import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getAnalytics } from '../../analytics.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

export function registerAnalyticsTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'get_analytics',
    'Returns operational and conversation analytics for a period: message counts (daily, UTC buckets), first-response times (average/median/p90, response rate), chat activity (awaiting reply, stale 7/30 days, unread), busiest chats, profile AI-refresh queue, outbox/draft/reminder counts, health snapshot history and insights.',
    {
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .default(30)
        .describe('Lookback window in days (default 30, max 365)'),
      account: ctx.accountParam,
    },
    async ({ days, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const analytics = getAnalytics({
          days: days || 30,
          accountId: acctId === 'all' ? undefined : acctId,
        });
        return jsonToolResult(analytics);
      } catch (err) {
        return errorToolResult('Error computing analytics', err);
      }
    }
  );
}
