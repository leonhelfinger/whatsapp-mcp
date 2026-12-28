import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { OPEN_AUTH, type AuthContext } from '../api-keys.js';
import { isDemoMode } from '../config.js';
import { resolveAccountIdFromDb } from '../db/index.js';
import { APP_VERSION } from '../version.js';
import { MCP_SERVER_INSTRUCTIONS, type McpToolContext } from './formatters.js';
import { installToolScopeGuard } from './tool-scopes.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerAnalyticsTools } from './tools/analytics.js';
import { registerAutomationTools } from './tools/automations.js';
import { registerDraftTools } from './tools/drafts.js';
import { registerMessagingTools } from './tools/messaging.js';
import { registerOutboxTools } from './tools/outbox.js';
import { registerOutboundTools } from './tools/outbound.js';
import { registerProfileTools } from './tools/profiles.js';
import { registerPushTools } from './tools/push.js';
import { registerRecallTools } from './tools/recall.js';
import { registerReminderTools } from './tools/reminders.js';
import { registerSemanticTools } from './tools/semantic.js';
import { registerTaskTools } from './tools/tasks.js';
import { registerWebhookTools } from './tools/webhooks.js';
import { registerWorkflowTools } from './tools/workflow.js';

export interface CreateMcpServerOptions {
  /** Scoped identity for this session. Omitted means full internal access. */
  auth?: AuthContext;
}

export function createWhatsAppMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const baseAuth = options.auth ?? OPEN_AUTH;
  const auth: AuthContext = isDemoMode()
    ? { ...baseAuth, scopes: ['read'] }
    : baseAuth;
  const ctx: McpToolContext = {
    authLabel: auth.label,
    authScopes: auth.scopes,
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
      capabilities: { logging: {} },
    }
  );

  installToolScopeGuard(server, auth);

  registerAccountTools(server, ctx);
  registerMessagingTools(server, ctx);
  registerProfileTools(server, ctx);
  registerOutboundTools(server, ctx);
  registerDraftTools(server, ctx);
  registerOutboxTools(server, ctx);
  registerReminderTools(server, ctx);
  registerPushTools(server, ctx);
  registerWebhookTools(server, ctx);
  registerTaskTools(server, ctx);
  registerAnalyticsTools(server, ctx);
  registerAutomationTools(server, ctx);
  registerSemanticTools(server, ctx);
  registerRecallTools(server, ctx);
  registerWorkflowTools(server, ctx);

  return server;
}
