import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getMessageById, normalizePhoneNumber } from '../../db/index.js';
import type { McpToolContext } from '../formatters.js';
import { errorToolResult, jsonToolResult, safeIsoDate } from '../formatters.js';
import {
  listOutboundAudit,
  listOutboundOptOuts as listOptOuts,
  setOutboundOptOut as setOptOut,
  clearOutboundOptOut as clearOptOut,
  getMessageDeliveryState as getDeliveryState,
} from '../../outbound-controls.js';

export function registerOutboundTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'get_message_delivery_status',
    'Returns the last delivery state recorded for a sent WhatsApp message: sent, delivered, read, failed or unknown.',
    {
      message_id: z.string().describe('The message ID returned by send_whatsapp_message or send_media'),
      account: ctx.accountParam,
    },
    async ({ message_id, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const row = getMessageById(message_id, acctId === 'all' ? undefined : acctId);
        if (!row) {
          throw new Error(`Message "${message_id}" was not found.`);
        }
        const state = getDeliveryState(row.account_id || 'default', message_id) ?? 'sent';
        return jsonToolResult({
          message_id,
          account_id: row.account_id || 'default',
          delivery_state: state,
          from_me: Boolean(row.from_me),
          chat_jid: row.chat_jid,
        });
      } catch (err) {
        return errorToolResult('Error retrieving message delivery status', err);
      }
    }
  );

  server.tool(
    'set_outbound_opt_out',
    'Blocks or unblocks outbound messages to a contact, phone number or JID on one account. Used as a do-not-contact safety control.',
    {
      recipient: z.string().describe('Contact name, phone number, or WhatsApp JID to opt out'),
      opted_out: z.boolean().describe('true blocks outbound messages; false removes the block'),
      reason: z.string().optional().describe('Optional reason stored with the opt-out'),
      account: ctx.accountParam,
    },
    async ({ recipient, opted_out, reason, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') throw new Error('set_outbound_opt_out needs a specific account, not "all".');
        const resolved = normalizePhoneNumber(recipient, acctId);
        if (opted_out) setOptOut(acctId, resolved.jid, reason);
        else clearOptOut(acctId, resolved.jid);
        return jsonToolResult({
          account_id: acctId,
          jid: resolved.jid,
          opted_out,
        });
      } catch (err) {
        return errorToolResult('Error updating outbound opt-out', err);
      }
    }
  );

  server.tool(
    'list_outbound_opt_outs',
    'Lists contacts that are blocked from receiving outbound messages by the opt-out safety control.',
    {
      account: ctx.accountParam,
    },
    async ({ account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const entries = listOptOuts(acctId);
        return jsonToolResult({
          count: entries.length,
          opt_outs: entries.map((entry) => ({
            account_id: entry.account_id,
            jid: entry.jid,
            reason: entry.reason,
            created_at: safeIsoDate(entry.created_at),
          })),
        });
      } catch (err) {
        return errorToolResult('Error listing outbound opt-outs', err);
      }
    }
  );

  server.tool(
    'list_outbound_audit',
    'Returns the recent outbound action audit trail with account, tool, result, recipient, message ID and detail.',
    {
      limit: z.number().int().min(1).max(200).optional().default(50),
      account: ctx.accountParam,
    },
    async ({ limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const rows = listOutboundAudit(limit, acctId);
        return jsonToolResult({
          count: rows.length,
          audit: rows.map((row) => ({ ...row, created_at: safeIsoDate(row.created_at) })),
        });
      } catch (err) {
        return errorToolResult('Error listing outbound audit trail', err);
      }
    }
  );
}
