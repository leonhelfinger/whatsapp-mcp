import crypto from 'node:crypto';
import { getDatabase } from './db/index.js';
import {
  cosineSimilarity,
  embedText,
  embedTexts,
  embeddingModelId,
  getEmbeddingStatus,
} from './embeddings.js';
import { logger } from './logger.js';

export type SemanticKind = 'message' | 'memory';

const MAX_EMBED_CHARS = 2000;
const EMBED_BATCH_SIZE = 32;
const EXCLUDED_MESSAGE_TEXT = "('', '[Non-text message]')";

export interface SemanticIndexOptions {
  accountId?: string;
  chatJid?: string;
  limit?: number;
  force?: boolean;
  now?: number;
}

export interface SemanticIndexResult {
  model: string;
  messages_indexed: number;
  memories_indexed: number;
  skipped: number;
  considered: number;
  remaining_messages: number;
  remaining_memories: number;
}

export interface SemanticSearchOptions {
  query: string;
  limit?: number;
  accountId?: string;
  chatJid?: string;
  kinds?: SemanticKind[];
  minScore?: number;
  ensureIndex?: boolean;
  autoIndexLimit?: number;
}

interface MessageRow {
  id: string;
  account_id: string;
  chat_jid: string;
  text: string;
  timestamp: number;
}

interface MemoryRow {
  id: number;
  account_id: string;
  chat_jid: string | null;
  note: string;
  updated_at: number;
}

interface EmbeddingMetaRow {
  kind: SemanticKind;
  ref_id: string;
  text_hash: string;
}

interface SearchRow {
  kind: SemanticKind;
  ref_id: string;
  account_id: string;
  chat_jid: string | null;
  vector: Buffer;
  message_text: string | null;
  sender_name: string | null;
  from_me: number | null;
  message_ts: number | null;
  memory_note: string | null;
  memory_tags: string | null;
  memory_created: number | null;
  memory_updated: number | null;
}

function prepareText(text: string): string {
  return text.trim().slice(0, MAX_EMBED_CHARS);
}

function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function vectorToBlob(vector: number[]): Buffer {
  const floats = Float32Array.from(vector);
  return Buffer.from(floats.buffer);
}

function blobToVector(blob: Buffer): Float32Array {
  const copy = Buffer.from(blob);
  const arrayBuffer = copy.buffer.slice(
    copy.byteOffset,
    copy.byteOffset + copy.byteLength
  ) as ArrayBuffer;
  return new Float32Array(arrayBuffer);
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function remainingCounts(
  model: string,
  accountId?: string,
  chatJid?: string
): { messages: number; memories: number } {
  const db = getDatabase();
  const msgClauses = [`TRIM(COALESCE(m.text, '')) NOT IN ${EXCLUDED_MESSAGE_TEXT}`];
  const msgParams: string[] = [];
  if (accountId) {
    msgClauses.push('m.account_id = ?');
    msgParams.push(accountId);
  }
  if (chatJid) {
    msgClauses.push('m.chat_jid = ?');
    msgParams.push(chatJid);
  }
  const msgRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM messages m
       WHERE ${msgClauses.join(' AND ')}
         AND NOT EXISTS (
           SELECT 1 FROM semantic_embeddings e
           WHERE e.kind = 'message' AND e.ref_id = m.id
             AND e.account_id = m.account_id AND e.model = ?
         )`
    )
    .get(...msgParams, model) as { count: number };

  const memClauses = ["TRIM(COALESCE(mem.note, '')) <> ''"];
  const memParams: string[] = [];
  if (accountId) {
    memClauses.push('mem.account_id = ?');
    memParams.push(accountId);
  }
  if (chatJid) {
    memClauses.push('mem.chat_jid = ?');
    memParams.push(chatJid);
  }
  const memRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM conversation_memories mem
       WHERE ${memClauses.join(' AND ')}
         AND NOT EXISTS (
           SELECT 1 FROM semantic_embeddings e
           WHERE e.kind = 'memory' AND e.ref_id = CAST(mem.id AS TEXT)
             AND e.account_id = mem.account_id AND e.model = ?
         )`
    )
    .get(...memParams, model) as { count: number };

  return { messages: msgRow.count, memories: memRow.count };
}

/**
 * Embed recent messages and saved conversation memories that are not yet
 * indexed for the active embedding model (or whose text changed).
 * Re-run until remaining_* reaches zero to backfill the full history.
 */
export async function indexSemanticMemory(
  options: SemanticIndexOptions = {}
): Promise<SemanticIndexResult> {
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(options.limit ?? 1000, 5000));
  const model = embeddingModelId();
  const db = getDatabase();

  const accountClause = options.accountId ? ' AND account_id = ?' : '';
  const accountParams = options.accountId ? [options.accountId] : [];
  const chatClause = options.chatJid ? ' AND chat_jid = ?' : '';
  const chatParams = options.chatJid ? [options.chatJid] : [];

  const messages = db
    .prepare(
      `SELECT id, account_id, chat_jid, text, timestamp FROM messages
       WHERE TRIM(COALESCE(text, '')) NOT IN ${EXCLUDED_MESSAGE_TEXT}${accountClause}${chatClause}
       ORDER BY timestamp DESC, id DESC LIMIT ?`
    )
    .all(...accountParams, ...chatParams, limit) as MessageRow[];
  const memories = db
    .prepare(
      `SELECT id, account_id, chat_jid, note, updated_at FROM conversation_memories
       WHERE TRIM(COALESCE(note, '')) <> ''${accountClause}${chatClause}
       ORDER BY updated_at DESC, id DESC LIMIT ?`
    )
    .all(...accountParams, ...chatParams, limit) as MemoryRow[];

  const existing = new Map<string, string>();
  const existingRows = db
    .prepare('SELECT kind, ref_id, text_hash FROM semantic_embeddings WHERE model = ?')
    .all(model) as EmbeddingMetaRow[];
  for (const row of existingRows) {
    existing.set(`${row.kind}:${row.ref_id}`, row.text_hash);
  }

  interface IndexTask {
    kind: SemanticKind;
    refId: string;
    accountId: string;
    chatJid: string | null;
    text: string;
    hash: string;
  }
  const tasks: IndexTask[] = [];
  let skipped = 0;

  for (const row of messages) {
    const text = prepareText(String(row.text ?? ''));
    if (!text) continue;
    const hash = hashText(text);
    if (!options.force && existing.get(`message:${row.id}`) === hash) {
      skipped += 1;
      continue;
    }
    tasks.push({
      kind: 'message',
      refId: row.id,
      accountId: row.account_id || 'default',
      chatJid: row.chat_jid || null,
      text,
      hash,
    });
  }
  for (const row of memories) {
    const text = prepareText(String(row.note ?? ''));
    if (!text) continue;
    const refId = String(row.id);
    const hash = hashText(text);
    if (!options.force && existing.get(`memory:${refId}`) === hash) {
      skipped += 1;
      continue;
    }
    tasks.push({
      kind: 'memory',
      refId,
      accountId: row.account_id || 'default',
      chatJid: row.chat_jid ?? null,
      text,
      hash,
    });
  }

  const considered = messages.length + memories.length;
  let messagesIndexed = 0;
  let memoriesIndexed = 0;
  const upsert = db.prepare(
    `INSERT INTO semantic_embeddings
      (kind, ref_id, account_id, chat_jid, model, dim, vector, text_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind, ref_id, model) DO UPDATE SET
       account_id = excluded.account_id,
       chat_jid = excluded.chat_jid,
       dim = excluded.dim,
       vector = excluded.vector,
       text_hash = excluded.text_hash,
       updated_at = excluded.updated_at`
  );

  for (let start = 0; start < tasks.length; start += EMBED_BATCH_SIZE) {
    const batch = tasks.slice(start, start + EMBED_BATCH_SIZE);
    const embedded = await embedTexts(batch.map((task) => task.text));
    if (embedded.model !== model) {
      throw new Error(
        `Embedding model changed during indexing (${model} -> ${embedded.model}); re-run the index.`
      );
    }
    if (embedded.vectors.length !== batch.length) {
      throw new Error('Embedding provider returned fewer vectors than inputs.');
    }
    db.transaction(() => {
      batch.forEach((task, index) => {
        const vector = embedded.vectors[index];
        if (!Array.isArray(vector) || vector.length === 0) {
          throw new Error('Embedding provider returned an empty vector.');
        }
        upsert.run(
          task.kind,
          task.refId,
          task.accountId,
          task.chatJid,
          model,
          vector.length,
          vectorToBlob(vector),
          task.hash,
          now,
          now
        );
      });
    })();
    for (const task of batch) {
      if (task.kind === 'message') messagesIndexed += 1;
      else memoriesIndexed += 1;
    }
  }

  const remaining = remainingCounts(model, options.accountId, options.chatJid);
  return {
    model,
    messages_indexed: messagesIndexed,
    memories_indexed: memoriesIndexed,
    skipped,
    considered,
    remaining_messages: remaining.messages,
    remaining_memories: remaining.memories,
  };
}

/** Vector similarity search across indexed messages and conversation memories. */
export async function semanticSearch(options: SemanticSearchOptions) {
  const query = options.query.trim();
  if (!query) throw new Error('query must not be empty.');
  if (query.length > 2000) throw new Error('query is too long (max 2000 characters).');
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 10), 50));
  const minScore = Math.max(-1, Math.min(1, options.minScore ?? 0.08));
  const kinds: SemanticKind[] =
    options.kinds && options.kinds.length > 0
      ? [...new Set(options.kinds)].filter((kind): kind is SemanticKind =>
          kind === 'message' || kind === 'memory'
        )
      : ['message', 'memory'];
  if (kinds.length === 0) throw new Error('kinds must include "message" or "memory".');

  let indexResult: SemanticIndexResult | null = null;
  if (options.ensureIndex !== false) {
    const autoLimit = options.autoIndexLimit ?? 200;
    if (autoLimit > 0) {
      try {
        indexResult = await indexSemanticMemory({
          accountId: options.accountId,
          chatJid: options.chatJid,
          limit: autoLimit,
        });
      } catch (err) {
        logger.warn({ err }, '[semantic] Auto-index failed; searching the existing index');
      }
    }
  }

  const { model, vector: queryVector } = await embedText(query);
  const db = getDatabase();
  const clauses = ['e.model = ?'];
  const params: string[] = [model];
  if (options.accountId) {
    clauses.push('e.account_id = ?');
    params.push(options.accountId);
  }
  if (options.chatJid) {
    clauses.push('e.chat_jid = ?');
    params.push(options.chatJid);
  }
  clauses.push(`e.kind IN (${kinds.map(() => '?').join(', ')})`);
  params.push(...kinds);

  const rows = db
    .prepare(
      `SELECT e.kind, e.ref_id, e.account_id, e.chat_jid, e.vector,
              m.text AS message_text, m.sender_name, m.from_me, m.timestamp AS message_ts,
              mem.note AS memory_note, mem.tags AS memory_tags,
              mem.created_at AS memory_created, mem.updated_at AS memory_updated
       FROM semantic_embeddings e
       LEFT JOIN messages m
         ON e.kind = 'message' AND m.id = e.ref_id AND m.account_id = e.account_id
       LEFT JOIN conversation_memories mem
         ON e.kind = 'memory' AND CAST(mem.id AS TEXT) = e.ref_id
            AND mem.account_id = e.account_id
       WHERE ${clauses.join(' AND ')}`
    )
    .all(...params) as SearchRow[];

  interface SearchResult {
    kind: SemanticKind;
    score: number;
    account_id: string;
    chat_jid: string | null;
    text: string;
    message_id?: string;
    memory_id?: number;
    sender_name?: string | null;
    from_me?: boolean;
    timestamp?: string | null;
    tags?: string[];
    created_at?: string;
    updated_at?: string;
    sort_ts?: number;
  }
  const results: SearchResult[] = [];
  for (const row of rows) {
    if (row.kind === 'message' && row.message_text == null) continue;
    if (row.kind === 'memory' && row.memory_note == null) continue;
    let vector: Float32Array;
    try {
      vector = blobToVector(row.vector);
    } catch {
      continue;
    }
    if (vector.length !== queryVector.length) continue;
    const score = cosineSimilarity(queryVector, vector);
    if (!Number.isFinite(score) || score < minScore) continue;
    if (row.kind === 'message') {
      results.push({
        kind: 'message',
        score: round4(score),
        account_id: row.account_id,
        chat_jid: row.chat_jid,
        message_id: row.ref_id,
        sender_name: row.sender_name,
        from_me: Boolean(row.from_me),
        timestamp: row.message_ts === null ? null : new Date(row.message_ts).toISOString(),
        text: row.message_text ?? '',
        sort_ts: row.message_ts ?? 0,
      });
    } else {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(row.memory_tags || '[]');
        if (Array.isArray(parsed)) tags = parsed.map(String);
      } catch {
        tags = [];
      }
      results.push({
        kind: 'memory',
        score: round4(score),
        account_id: row.account_id,
        chat_jid: row.chat_jid,
        memory_id: Number(row.ref_id),
        text: row.memory_note ?? '',
        tags,
        created_at:
          row.memory_created === null ? undefined : new Date(row.memory_created).toISOString(),
        updated_at:
          row.memory_updated === null ? undefined : new Date(row.memory_updated).toISOString(),
        sort_ts: row.memory_updated ?? 0,
      });
    }
  }
  results.sort((a, b) => b.score - a.score || (b.sort_ts ?? 0) - (a.sort_ts ?? 0));
  const top = results.slice(0, limit).map(({ sort_ts: _sortTs, ...rest }) => rest);

  return {
    query,
    model,
    min_score: minScore,
    candidates: rows.length,
    count: top.length,
    results: top,
    auto_index: indexResult
      ? {
          messages_indexed: indexResult.messages_indexed,
          memories_indexed: indexResult.memories_indexed,
          remaining_messages: indexResult.remaining_messages,
          remaining_memories: indexResult.remaining_memories,
        }
      : null,
    note:
      top.length === 0
        ? rows.length === 0
          ? 'The index is empty for this model and filter. Run index_semantic_memory to backfill, or confirm the provider/model matches what was indexed.'
          : 'No results scored at or above min_score. Lower min_score or rephrase the query.'
        : undefined,
  };
}

/** Index and provider status for the active model, including remaining work. */
export function semanticMemoryStats(accountId?: string) {
  const model = embeddingModelId();
  const db = getDatabase();
  const accountClause = accountId ? ' AND account_id = ?' : '';
  const accountParams = accountId ? [accountId] : [];
  const count = (sql: string, params: string[]) =>
    (db.prepare(sql).get(...params) as { count: number }).count;
  const indexedMessages = count(
    `SELECT COUNT(*) AS count FROM semantic_embeddings WHERE kind = 'message' AND model = ?${accountClause}`,
    [model, ...accountParams]
  );
  const indexedMemories = count(
    `SELECT COUNT(*) AS count FROM semantic_embeddings WHERE kind = 'memory' AND model = ?${accountClause}`,
    [model, ...accountParams]
  );
  const eligibleMessages = count(
    `SELECT COUNT(*) AS count FROM messages WHERE TRIM(COALESCE(text, '')) NOT IN ${EXCLUDED_MESSAGE_TEXT}${accountClause}`,
    accountParams
  );
  const eligibleMemories = count(
    `SELECT COUNT(*) AS count FROM conversation_memories WHERE TRIM(COALESCE(note, '')) <> ''${accountClause}`,
    accountParams
  );
  const remaining = remainingCounts(model, accountId);
  return {
    ...getEmbeddingStatus(),
    account_id: accountId ?? 'all',
    indexed_messages: indexedMessages,
    indexed_memories: indexedMemories,
    eligible_messages: eligibleMessages,
    eligible_memories: eligibleMemories,
    remaining_messages: remaining.messages,
    remaining_memories: remaining.memories,
  };
}
