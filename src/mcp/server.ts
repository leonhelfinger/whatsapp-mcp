import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveAccountIdFromDb } from '../db/index.js';
import { APP_VERSION } from '../version.js';
import { MCP_SERVER_INSTRUCTIONS, type McpToolContext } from './formatters.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerMessagingTools } from './tools/messaging.js';
import { registerOutboundTools } from './tools/outbound.js';
import { registerProfileTools } from './tools/profiles.js';
import { registerRecallTools } from './tools/recall.js';
import { registerWorkflowTools } from './tools/workflow.js';

export function createWhatsAppMcpServer(): McpServer {
  const ctx: McpToolContext = {
    resolveAcct: (account?: string) => {
      if (account && account.trim().toLowerCase() === 'all') return 'all';
      return resolveAccountIdFromDb(account);
    },
    accountParam: z
      .string()
      .optional()
      .describe(
        'Optional WhatsApp account ID, label, or phone number (or "all" for read/list tools). Defaults to the primary account.'
      ),
  };

  const server = new McpServer(
    {
      name: 'whatsapp-mcp',
      version: APP_VERSION,
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
    }
  );

  registerAccountTools(server, ctx);
  registerMessagingTools(server, ctx);
  registerProfileTools(server, ctx);
  registerOutboundTools(server, ctx);
  registerRecallTools(server, ctx);
  registerWorkflowTools(server, ctx);

  return server;
}
