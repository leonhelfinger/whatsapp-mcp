import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveAccountIdFromDb } from '../db/index.js';
import { MCP_SERVER_INSTRUCTIONS, type McpToolContext } from './formatters.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerMessagingTools } from './tools/messaging.js';
import { registerProfileTools } from './tools/profiles.js';

export function createWhatsAppMcpServer(defaultAccountId?: string): McpServer {
  const pinnedAccount = defaultAccountId ? resolveAccountIdFromDb(defaultAccountId) : undefined;

  const ctx: McpToolContext = {
    pinnedAccount,
    resolveAcct: (account?: string) => {
      if (account && account.trim().toLowerCase() === 'all') return 'all';
      return resolveAccountIdFromDb(account || pinnedAccount);
    },
    accountParam: z
      .string()
      .optional()
      .describe(
        'Optional WhatsApp account ID, label, or phone number (or "all" for read/list tools). Defaults to this endpoint\'s pinned or primary account.'
      ),
  };

  const server = new McpServer(
    {
      name: 'whatsapp-mcp',
      version: '2.0.0',
    },
    {
      instructions:
        MCP_SERVER_INSTRUCTIONS +
        (pinnedAccount
          ? `\n\nACCOUNT SCOPE: This MCP session is pinned by default to WhatsApp account "${pinnedAccount}". Call \`list_whatsapp_accounts\` or pass \`account\` to inspect other accounts.`
          : `\n\nMULTI-ACCOUNT: Multiple WhatsApp accounts may be connected. Call \`list_whatsapp_accounts\` to inspect accounts and pass \`account\` to target a specific account.`),
    }
  );

  registerAccountTools(server, ctx);
  registerMessagingTools(server, ctx);
  registerProfileTools(server, ctx);

  return server;
}
