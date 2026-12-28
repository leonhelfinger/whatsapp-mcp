import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { findChat, getChatHistory, getMessageContext } from '../../db/index.js';
import { getProfileByJid, toCompactSummary } from '../../profiles/index.js';
import {
  listConversationMemories,
  saveConversationMemory,
} from '../../conversation-memory.js';
import {
  errorToolResult,
  formatMessageForMcp,
  getReactionSummaries,
  jsonToolResult,
  safeIsoDate,
  type McpToolContext,
} from '../formatters.js';

export function registerRecallTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'get_conversation_digest',
    'One-call conversation snapshot: chat info, compact profile, message counts, last-message direction, recent messages, and saved conversation notes.',
    {
      chat: z
        .string()
        .describe('Contact name, group title, phone number, or WhatsApp chat JID'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .default(50)
        .describe('Recent messages to summarize (default: 50)'),
      account: ctx.accountParam,
    },
    async ({ chat, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const effectiveLimit = Math.min(Math.max(1, limit), 200);
        const history = getChatHistory(chat, effectiveLimit, acctId);
        if (!history.chat) {
          throw new Error(`Could not resolve "${chat}" to a known conversation.`);
        }

        const accountId = history.chat.account_id || (acctId === 'all' ? 'default' : acctId);
        const messages = history.messages;
        const reactions = getReactionSummaries(messages);
        const formatted = messages.map((message) =>
          formatMessageForMcp(message, history.chat?.name ?? null, reactions)
        );
        const latest = messages[messages.length - 1];
        const lastInbound = [...messages].reverse().find((message) => !message.from_me);
        const lastOutbound = [...messages].reverse().find((message) => message.from_me);
        const participants = new Map<string, number>();
        for (const message of messages) {
          const name = message.sender_name || message.sender_jid;
          participants.set(name, (participants.get(name) || 0) + 1);
        }

        return jsonToolResult({
          chat: {
            name: history.chat.name,
            jid: history.chat.jid,
            phone_number: history.chat.phone_number,
            is_group: history.chat.jid?.endsWith('@g.us') ?? false,
          },
          window: {
            requested_limit: effectiveLimit,
            message_count: messages.length,
            first_message_at: messages[0] ? safeIsoDate(messages[0].timestamp) : null,
            last_message_at: latest ? safeIsoDate(latest.timestamp) : null,
          },
          counts: {
            inbound: messages.filter((message) => !message.from_me).length,
            outbound: messages.filter((message) => message.from_me).length,
            media: formatted.filter((message) => message.has_media).length,
          },
          awaiting_reply: Boolean(latest && !latest.from_me),
          last_message_preview: latest
            ? { id: latest.id, from_me: Boolean(latest.from_me), text: latest.text.slice(0, 240) }
            : null,
          last_inbound_at: lastInbound ? safeIsoDate(lastInbound.timestamp) : null,
          last_outbound_at: lastOutbound ? safeIsoDate(lastOutbound.timestamp) : null,
          top_participants: [...participants.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([name, count]) => ({ name, messages: count })),
          profile: toCompactSummary(getProfileByJid(history.chat.jid, accountId)),
          memories: listConversationMemories(accountId, history.chat.jid, 20),
          recent_messages: formatted.slice(-10),
        });
      } catch (err) {
        return errorToolResult('Error building conversation digest', err);
      }
    }
  );

  server.tool(
    'get_message_context',
    'Returns a message with the messages immediately before and after it in the same chat. Useful for recovering context around a search hit.',
    {
      message_id: z.string().describe('The message ID to center the context around'),
      before: z.number().int().min(0).max(50).optional().default(5),
      after: z.number().int().min(0).max(50).optional().default(5),
      account: ctx.accountParam,
    },
    async ({ message_id, before, after, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const context = getMessageContext(
          message_id,
          acctId === 'all' ? undefined : acctId,
          before,
          after
        );
        if (!context) throw new Error(`Message "${message_id}" was not found.`);

        const chat = findChat(context.target.chat_jid, context.target.account_id);
        const all = [...context.before, context.target, ...context.after];
        const reactions = getReactionSummaries(all);
        return jsonToolResult({
          message_id,
          account_id: context.target.account_id || 'default',
          chat_jid: context.target.chat_jid,
          chat_name: chat?.name ?? null,
          before: context.before.map((message) =>
            formatMessageForMcp(message, chat?.name ?? null, reactions)
          ),
          target: formatMessageForMcp(context.target, chat?.name ?? null, reactions),
          after: context.after.map((message) =>
            formatMessageForMcp(message, chat?.name ?? null, reactions)
          ),
        });
      } catch (err) {
        return errorToolResult('Error retrieving message context', err);
      }
    }
  );

  server.tool(
    'save_conversation_memory',
    'Saves a durable note for one WhatsApp conversation (facts, commitments, open loops). These notes are returned again by get_conversation_digest.',
    {
      chat: z
        .string()
        .describe('Contact name, group title, phone number, or WhatsApp chat JID'),
      note: z.string().min(1).max(4000).describe('The note to remember for this conversation'),
      tags: z.array(z.string()).max(10).optional().describe('Optional short tags for the note'),
      account: ctx.accountParam,
    },
    async ({ chat, note, tags, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        if (acctId === 'all') throw new Error('save_conversation_memory needs a specific account.');
        const matched = findChat(chat, acctId);
        if (!matched) throw new Error(`Could not resolve "${chat}" to a known conversation.`);
        const memory = saveConversationMemory(acctId, matched.jid, note, tags || []);
        return jsonToolResult({
          saved: true,
          memory: { ...memory, created_at: safeIsoDate(memory.created_at), updated_at: safeIsoDate(memory.updated_at) },
        });
      } catch (err) {
        return errorToolResult('Error saving conversation memory', err);
      }
    }
  );

  server.tool(
    'list_conversation_memories',
    'Lists durable notes saved for one conversation, or all recent conversation notes for the selected account.',
    {
      chat: z.string().optional().describe('Optional chat filter (name, phone number, or JID)'),
      limit: z.number().int().min(1).max(200).optional().default(50),
      account: ctx.accountParam,
    },
    async ({ chat, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        let chatJid: string | undefined;
        if (chat) {
          const matched = findChat(chat, acctId);
          if (!matched) throw new Error(`Could not resolve "${chat}" to a known conversation.`);
          chatJid = matched.jid;
        }
        const memories = listConversationMemories(
          acctId,
          chatJid,
          limit
        ).map((memory) => ({
          ...memory,
          created_at: safeIsoDate(memory.created_at),
          updated_at: safeIsoDate(memory.updated_at),
        }));
        return jsonToolResult({ count: memories.length, memories });
      } catch (err) {
        return errorToolResult('Error listing conversation memories', err);
      }
    }
  );
}
