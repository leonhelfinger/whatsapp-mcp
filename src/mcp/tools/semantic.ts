import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizePhoneNumber } from '../../db/index.js';
import { isDemoMode } from '../../config.js';
import { getEmbeddingStatus } from '../../embeddings.js';
import {
  indexSemanticMemory,
  semanticMemoryStats,
  semanticSearch,
  type SemanticKind,
} from '../../semantic-memory.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

function resolveOptionalChat(chat: string | undefined, accountId: string | undefined): string | undefined {
  if (!chat || !chat.trim()) return undefined;
  const resolved = normalizePhoneNumber(chat.trim(), accountId);
  if (!resolved.jid.includes('@')) {
    throw new Error(`Could not resolve "${chat}" to a WhatsApp contact, group, phone number, or JID.`);
  }
  return resolved.jid;
}

export function registerSemanticTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'semantic_search',
    'Finds messages and saved conversation memories that sound like a natural-language query, using the configured embedding provider (default: offline local hashed n-gram embeddings; optionally an OpenAI-compatible endpoint). Auto-indexes up to 200 recent unindexed items per call; run index_semantic_memory to backfill the rest.',
    {
      query: z.string().describe('What you are looking for, in natural language (max 2000 chars)'),
      limit: z.number().int().min(1).max(50).optional().default(10),
      kinds: z
        .array(z.enum(['message', 'memory']))
        .optional()
        .describe('Restrict to messages, conversation memories or both (default: both)'),
      chat: z
        .string()
        .optional()
        .describe('Optional chat filter: contact name, group title, phone number, or JID'),
      min_score: z
        .number()
        .min(-1)
        .max(1)
        .optional()
        .default(0.08)
        .describe('Minimum cosine similarity score (default 0.08)'),
      auto_index: z
        .boolean()
        .optional()
        .default(true)
        .describe('Index recent unindexed items before searching (default: true)'),
      account: ctx.accountParam,
    },
    async ({ query, limit, kinds, chat, min_score, auto_index, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const accountId = acctId === 'all' ? undefined : acctId;
        const chatJid = resolveOptionalChat(chat, accountId || 'default');
        const result = await semanticSearch({
          query,
          limit: limit || 10,
          kinds: kinds as SemanticKind[] | undefined,
          chatJid,
          accountId,
          minScore: min_score ?? 0.08,
          ensureIndex: auto_index !== false && !isDemoMode(),
        });
        return jsonToolResult({
          ...result,
          embedding: getEmbeddingStatus(),
        });
      } catch (err) {
        return errorToolResult('Error running semantic search', err);
      }
    }
  );

  server.tool(
    'index_semantic_memory',
    'Builds or refreshes the semantic index for messages and saved conversation memories (draft scope). Indexes up to limit most recent items for the active embedding model; re-run until remaining_messages and remaining_memories are zero to backfill. Changing EMBEDDINGS_PROVIDER/MODEL requires reindexing (old vectors are kept under their model id and ignored).',
    {
      limit: z.number().int().min(1).max(5000).optional().default(1000),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe('Re-embed items even when their text hash is unchanged'),
      chat: z
        .string()
        .optional()
        .describe('Optional chat filter: contact name, group title, phone number, or JID'),
      account: ctx.accountParam,
    },
    async ({ limit, force, chat, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const accountId = acctId === 'all' ? undefined : acctId;
        const chatJid = resolveOptionalChat(chat, accountId || 'default');
        const indexed = await indexSemanticMemory({
          accountId,
          chatJid,
          limit: limit || 1000,
          force: force === true,
        });
        return jsonToolResult({
          status: 'indexed',
          ...indexed,
          stats: semanticMemoryStats(accountId),
        });
      } catch (err) {
        return errorToolResult('Error indexing semantic memory', err);
      }
    }
  );
}
