import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describeScopes, hasScope, type ApiScope, type AuthContext } from '../api-keys.js';

/**
 * Minimum scope required by each MCP tool.
 *
 * - read:  queries, media viewing, waiting for messages, reading drafts/outbox.
 * - draft: local writes (profiles, notes, workflow state, drafts) but nothing
 *          that leaves the server as a message.
 * - send:  outbound WhatsApp actions and draft confirmation; implies draft+read.
 * - admin: maintenance/network sync operations and anything unmapped.
 *
 * Unknown tools default to admin so a newly added tool is never accidentally
 * exposed to a read-only or send-only client before its scope is classified.
 */
export const TOOL_SCOPES: Record<string, ApiScope> = {
  // Messaging reads
  get_unread_messages: 'read',
  get_chat_history: 'read',
  get_recent_messages_feed: 'read',
  wait_for_messages: 'read',
  get_all_chat_history: 'read',
  search_messages: 'read',
  download_media: 'read',
  view_media: 'read',
  list_recent_chats: 'read',
  search_chats: 'read',
  list_groups: 'read',

  // Profiles and recall
  get_contact_profile: 'read',
  update_contact_profile: 'draft',
  list_contact_profiles: 'read',
  rebuild_contact_profile: 'draft',
  get_writing_brief: 'read',
  get_conversation_digest: 'read',
  get_message_context: 'read',
  save_conversation_memory: 'draft',
  list_conversation_memories: 'read',

  // Inbox workflow
  get_inbox: 'read',
  update_chat_workflow: 'draft',
  mark_chat_read: 'draft',

  // Accounts
  list_whatsapp_accounts: 'read',
  get_connection_status: 'read',
  sync_whatsapp_data: 'admin',
  sync_chat_history: 'admin',
  sync_all_chats_history: 'admin',

  // Outbound safety and drafts
  get_message_delivery_status: 'read',
  list_outbound_opt_outs: 'read',
  list_outbound_audit: 'read',
  set_outbound_opt_out: 'send',
  create_outbound_draft: 'draft',
  get_outbound_draft: 'read',
  list_outbound_drafts: 'read',
  update_outbound_draft: 'draft',
  cancel_outbound_draft: 'draft',
  send_outbound_draft: 'send',
  send_whatsapp_message: 'send',
  send_media: 'send',
  send_reaction: 'send',
  schedule_message: 'send',
  list_outbox: 'read',
  retry_outbox_item: 'send',
  cancel_outbox_item: 'send',

  // Reminders
  create_reminder: 'draft',
  list_reminders: 'read',
  complete_reminder: 'draft',
  cancel_reminder: 'draft',

  // Push subscriptions (in-memory, per MCP session)
  subscribe_events: 'read',
  unsubscribe_events: 'read',
  get_event_subscription: 'read',

  // Webhook management (admin only)
  create_webhook: 'admin',
  list_webhooks: 'admin',
  update_webhook: 'admin',
  delete_webhook: 'admin',
  list_webhook_deliveries: 'admin',
  retry_webhook_delivery: 'admin',

  // Thread tasks
  create_task: 'draft',
  list_tasks: 'read',
  update_task: 'draft',
  complete_task: 'draft',
  delete_task: 'draft',

  // Analytics
  get_analytics: 'read',

  // Automation rules (admin only)
  create_automation_rule: 'admin',
  list_automation_rules: 'admin',
  update_automation_rule: 'admin',
  delete_automation_rule: 'admin',
  test_automation_rule: 'admin',
  list_automation_runs: 'admin',

  // Semantic memory
  semantic_search: 'read',
  index_semantic_memory: 'draft',
};

export function requiredScopeForTool(toolName: string): ApiScope {
  return TOOL_SCOPES[toolName] ?? 'admin';
}

/**
 * Wrap `server.tool` so every registered handler checks the caller's scopes
 * before running. The SDK overloads always put the callback last, so the
 * wrapper is independent of parameters/annotations.
 */
export function installToolScopeGuard(server: McpServer, auth: AuthContext): void {
  const target = server as unknown as { tool: (...args: unknown[]) => unknown };
  const original = target.tool.bind(server);

  target.tool = (...args: unknown[]) => {
    const toolName = String(args[0]);
    const required = requiredScopeForTool(toolName);
    const handlerIndex = args.length - 1;
    const handler = args[handlerIndex];

    if (typeof handler === 'function') {
      const run = handler as (...handlerArgs: unknown[]) => unknown;
      args[handlerIndex] = async (...handlerArgs: unknown[]) => {
        if (!hasScope(auth.scopes, required)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `Permission denied: tool "${toolName}" requires the "${required}" scope. ` +
                  `API key "${auth.label}" has scopes: ${describeScopes(auth.scopes)}. ` +
                  `Ask the operator for a key with the "${required}" scope.`,
              },
            ],
          };
        }
        return run(...handlerArgs);
      };
    }

    return original(...args);
  };
}
