import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createAutomationRule,
  deleteAutomationRule,
  listAutomationRules,
  listAutomationRuns,
  summarizeAutomationRule,
  summarizeAutomationRun,
  testAutomationRule,
  updateAutomationRule,
} from '../../automations.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const triggerSchema = z.enum(['message_received', 'message_sent']);

const conditionsSchema = z
  .object({
    text_contains: z.union([z.string(), z.array(z.string())]).optional(),
    text_matches: z.string().optional(),
    chat_jid: z.string().optional(),
    chat_contains: z.string().optional(),
    sender_jid: z.string().optional(),
    sender_contains: z.string().optional(),
    is_group: z.boolean().optional(),
    has_media: z.boolean().optional(),
  })
  .strict()
  .optional();

const actionSchema = z
  .object({
    type: z.enum([
      'set_workflow_task',
      'pin_chat',
      'mute_chat',
      'snooze_chat',
      'add_profile_tag',
      'create_reminder',
    ]),
    text: z.string().optional(),
    status: z.enum(['open', 'done']).optional(),
    minutes: z.number().optional(),
    hours: z.number().optional(),
    tag: z.string().optional(),
    message: z.string().optional(),
    in_minutes: z.number().optional(),
    in_hours: z.number().optional(),
    if_no_reply: z.boolean().optional(),
  })
  .strict();

export function registerAutomationTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'create_automation_rule',
    'Creates an event-driven automation rule (admin only). Triggers on inbound or outbound messages; conditions match text (contains/regex), chat/sender JIDs, group and media flags; actions update chat workflow (task/pin/mute/snooze), add a profile tag, or create a reminder. Rules never send WhatsApp messages. All conditions must match; placeholders {text}, {sender_name}, {sender_jid}, {chat_jid}, {account_id}, {message_id} work in action texts.',
    {
      name: z.string().describe('Rule name (1–120 characters)'),
      description: z.string().optional(),
      account: z
        .string()
        .optional()
        .describe('Account id/label for the rule (default: primary account; pass "all" for every account)'),
      trigger_type: triggerSchema
        .optional()
        .default('message_received')
        .describe('message_received (inbound) or message_sent (outbound)'),
      conditions: conditionsSchema.describe(
        'Optional AND-ed conditions. text_contains matches all listed strings (case-insensitive); text_matches is an inline regex (max 200 chars); is_group/has_media are booleans.'
      ),
      actions: z
        .array(actionSchema)
        .describe(
          '1–10 actions: {type:"set_workflow_task", text, status?}, {type:"pin_chat"}, {type:"mute_chat"}, {type:"snooze_chat", minutes?|hours?}, {type:"add_profile_tag", tag}, {type:"create_reminder", message, in_minutes?|in_hours?, if_no_reply?}'
        ),
      enabled: z.boolean().optional().default(true),
    },
    async ({ name, description, account, trigger_type, conditions, actions, enabled }) => {
      try {
        const acct = ctx.resolveAcct(account);
        const rule = createAutomationRule({
          name,
          description: description ?? null,
          accountId: acct === 'all' ? null : acct,
          triggerType: trigger_type,
          conditions,
          actions,
          enabled,
          createdBy: ctx.authLabel,
        });
        return jsonToolResult({
          status: 'created',
          rule: summarizeAutomationRule(rule),
          note:
            'Rules run when live message events are emitted. Use test_automation_rule to dry-run conditions before relying on them.',
        });
      } catch (err) {
        return errorToolResult('Error creating automation rule', err);
      }
    }
  );

  server.tool(
    'list_automation_rules',
    'Lists automation rules with triggers, conditions, actions, enabled state, trigger count and last run time (admin only).',
    {
      enabled: z.boolean().optional().describe('Filter by enabled state'),
      limit: z.number().int().min(1).max(100).optional().default(50),
    },
    async ({ enabled, limit }) => {
      try {
        const rules = listAutomationRules({ enabled, limit: limit || 50 });
        return jsonToolResult({
          count: rules.length,
          rules: rules.map(summarizeAutomationRule),
        });
      } catch (err) {
        return errorToolResult('Error listing automation rules', err);
      }
    }
  );

  server.tool(
    'update_automation_rule',
    'Updates an automation rule (admin only): name, description, enabled state, account scope, trigger, conditions or actions.',
    {
      rule_id: z.string().describe('Rule id from create_automation_rule/list_automation_rules'),
      name: z.string().optional(),
      description: z.union([z.string(), z.null()]).optional(),
      enabled: z.boolean().optional(),
      account: z
        .union([z.string(), z.null()])
        .optional()
        .describe('Account id/label, "all" or null for every account; omit to keep the current scope'),
      trigger_type: triggerSchema.optional(),
      conditions: conditionsSchema,
      actions: z.array(actionSchema).optional(),
    },
    async ({ rule_id, name, description, enabled, account, trigger_type, conditions, actions }) => {
      try {
        let accountId: string | null | undefined;
        if (account === null) {
          accountId = null;
        } else if (account !== undefined) {
          const acct = ctx.resolveAcct(account);
          accountId = acct === 'all' ? null : acct;
        }
        const rule = updateAutomationRule(rule_id, {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(accountId !== undefined ? { accountId } : {}),
          ...(trigger_type !== undefined ? { triggerType: trigger_type } : {}),
          ...(conditions !== undefined ? { conditions } : {}),
          ...(actions !== undefined ? { actions } : {}),
        });
        return jsonToolResult({ status: 'updated', rule: summarizeAutomationRule(rule) });
      } catch (err) {
        return errorToolResult('Error updating automation rule', err);
      }
    }
  );

  server.tool(
    'delete_automation_rule',
    'Deletes an automation rule (admin only). Existing run history is kept.',
    {
      rule_id: z.string().describe('Rule id to delete'),
    },
    async ({ rule_id }) => {
      try {
        const deleted = deleteAutomationRule(rule_id);
        if (!deleted) throw new Error(`Automation rule "${rule_id}" was not found.`);
        return jsonToolResult({ status: 'deleted', rule_id });
      } catch (err) {
        return errorToolResult('Error deleting automation rule', err);
      }
    }
  );

  server.tool(
    'test_automation_rule',
    'Dry-runs an automation rule against a sample message and returns whether its conditions match and the actions it would apply. Nothing is written and no events are emitted (admin only).',
    {
      rule_id: z.string().describe('Rule id to test'),
      text: z.string().optional().describe('Sample message text (default empty)'),
      sender_name: z.string().optional(),
      sender_jid: z.string().optional(),
      chat_jid: z.string().optional(),
      is_group: z.boolean().optional(),
      has_media: z.boolean().optional(),
      account: z
        .string()
        .optional()
        .describe('Optional sample account override (defaults to the rule account or primary)'),
    },
    async ({ rule_id, text, sender_name, sender_jid, chat_jid, is_group, has_media, account }) => {
      try {
        let sampleAccount: string | undefined;
        if (account) {
          const acct = ctx.resolveAcct(account);
          sampleAccount = acct === 'all' ? 'default' : acct;
        }
        const result = testAutomationRule(rule_id, {
          text,
          sender_name,
          sender_jid,
          chat_jid,
          is_group,
          has_media,
          account_id: sampleAccount,
        });
        return jsonToolResult(result);
      } catch (err) {
        return errorToolResult('Error testing automation rule', err);
      }
    }
  );

  server.tool(
    'list_automation_runs',
    'Lists recent automation rule runs with the triggering event and applied action results (admin only).',
    {
      rule_id: z.string().optional().describe('Optional rule id filter'),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    async ({ rule_id, limit }) => {
      try {
        const runs = listAutomationRuns({ ruleId: rule_id, limit: limit || 20 });
        return jsonToolResult({
          count: runs.length,
          runs: runs.map(summarizeAutomationRun),
        });
      } catch (err) {
        return errorToolResult('Error listing automation runs', err);
      }
    }
  );
}
