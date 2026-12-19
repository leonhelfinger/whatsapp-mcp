import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getPublicUrl } from '../../config.js';
import { resolveAccountIdFromDb } from '../../db/index.js';
import {
  getWhatsAppStatus,
  listWhatsAppAccountStatuses,
  requestChatHistory,
  syncAllChatsHistory,
  syncGroups,
} from '../../whatsapp/index.js';
import {
  errorToolResult,
  jsonToolResult,
  safeIsoDate,
  type McpToolContext,
} from '../formatters.js';

export function registerAccountTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'list_whatsapp_accounts',
    'Lists all connected or configured WhatsApp accounts, their labels, phone numbers, connection states, and the one shared MCP/SSE URL. Pass the account parameter to any tool to choose an account.',
    {},
    async () => {
      const accounts = listWhatsAppAccountStatuses();
      const baseUrl = getPublicUrl();
      return jsonToolResult({
        mcp_url: `${baseUrl}/mcp`,
        sse_url: `${baseUrl}/sse`,
        primary_account_id: resolveAccountIdFromDb(),
        count: accounts.length,
        accounts: accounts.map((a) => ({
          account_id: a.accountId,
          label: a.label,
          is_primary: a.isPrimary,
          connected: a.connected,
          state: a.state,
          user_name: a.userName,
          phone_number: a.phoneNumber,
          has_pending_qr: Boolean(a.qrCode),
          last_connected: safeIsoDate(a.lastConnectedTime),
        })),
        usage: 'All accounts use the same URL. Pass account (id, label or phone number) to a tool; read tools accept "all".',
      });
    }
  );

  server.tool(
    'sync_whatsapp_data',
    'Forces a refresh of all participating WhatsApp groups and synchronizes contacts from WhatsApp into the local SQLite database.',
    {
      account: ctx.accountParam,
    },
    async ({ account }) => {
      try {
        const targetAcct = ctx.resolveAcct(account);
        if (targetAcct === 'all') {
          throw new Error('sync_whatsapp_data needs a specific account, not "all".');
        }
        const syncedCount = await syncGroups(targetAcct);
        return jsonToolResult({
          status: 'success',
          synced_groups: syncedCount,
          message: `Successfully refreshed ${syncedCount} groups from WhatsApp.`,
        });
      } catch (err) {
        return errorToolResult('Error synchronizing data', err);
      }
    }
  );

  server.tool(
    'sync_chat_history',
    'Requests past chat history for a group or contact directly from the primary WhatsApp device.',
    {
      chat_identifier: z
        .string()
        .describe('Target group title (e.g. "Project Alpha"), contact name, phone number, or JID'),
      count: z
        .number()
        .optional()
        .default(50)
        .describe('Number of historical messages to request (default: 50)'),
      account: ctx.accountParam,
    },
    async ({ chat_identifier, count, account }) => {
      try {
        const targetAcct = ctx.resolveAcct(account);
        if (targetAcct === 'all') {
          throw new Error('sync_chat_history needs a specific account, not "all".');
        }
        const result = await requestChatHistory(chat_identifier, count || 50, targetAcct);
        return jsonToolResult(result);
      } catch (err) {
        return errorToolResult('Error requesting chat history', err);
      }
    }
  );

  server.tool(
    'sync_all_chats_history',
    'Dispatches on-demand history sync requests for all participating WhatsApp groups and active conversations to your primary device.',
    {
      count_per_chat: z
        .number()
        .optional()
        .default(20)
        .describe('Number of messages to request per conversation (default: 20)'),
      account: ctx.accountParam,
    },
    async ({ count_per_chat, account }) => {
      try {
        const targetAcct = ctx.resolveAcct(account);
        if (targetAcct === 'all') {
          throw new Error('sync_all_chats_history needs a specific account, not "all".');
        }
        const result = await syncAllChatsHistory(count_per_chat || 20, targetAcct);
        return jsonToolResult(result);
      } catch (err) {
        return errorToolResult('Error synchronizing all chats', err);
      }
    }
  );

  server.tool(
    'get_connection_status',
    'Returns current WhatsApp connection status, linked account info, and connected account counts.',
    {
      account: ctx.accountParam,
    },
    async ({ account }) => {
      const targetAcct = ctx.resolveAcct(account);
      const status = getWhatsAppStatus(targetAcct === 'all' ? undefined : targetAcct);
      const allAccounts = listWhatsAppAccountStatuses();
      return jsonToolResult({
        account_id: status.accountId,
        label: status.label,
        connected: status.connected,
        state: status.state,
        user_name: status.userName,
        phone_number: status.phoneNumber,
        user_jid: status.userJid,
        has_qr: Boolean(status.qrCode),
        last_connected: safeIsoDate(status.lastConnectedTime),
        total_accounts: allAccounts.length,
        connected_accounts: allAccounts.filter((a) => a.connected).length,
      });
    }
  );
}
