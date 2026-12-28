import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import {
  cosineSimilarity,
  embedText,
  embedTexts,
  embeddingModelId,
  getEmbeddingConfig,
  getEmbeddingStatus,
  hashEmbedding,
  HASH_EMBEDDING_DIM,
  HASH_EMBEDDING_MODEL,
} from '../src/embeddings.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { createServerApp } from '../src/server.js';
import {
  indexSemanticMemory,
  semanticMemoryStats,
  semanticSearch,
} from '../src/semantic-memory.js';

const JID_A = '15550009111@s.whatsapp.net';
const JID_B = '15550009222@s.whatsapp.net';
const ENV_KEYS = [
  'STORAGE_DIR',
  'EMBEDDINGS_PROVIDER',
  'EMBEDDINGS_MODEL',
  'EMBEDDINGS_BASE_URL',
  'EMBEDDINGS_API_KEY',
  'EMBEDDINGS_TIMEOUT_MS',
  'API_KEY',
  'API_KEYS',
  'CRM_PASSWORD',
  'RATE_LIMIT_RPM',
];
const savedEnv: Record<string, string | undefined> = {};

function saveEnv(): void {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function clearEmbeddingEnv(): void {
  delete process.env.EMBEDDINGS_PROVIDER;
  delete process.env.EMBEDDINGS_MODEL;
  delete process.env.EMBEDDINGS_BASE_URL;
  delete process.env.EMBEDDINGS_API_KEY;
  delete process.env.EMBEDDINGS_TIMEOUT_MS;
}

function seedMessage(
  id: string,
  chatJid: string,
  text: string,
  fromMe: boolean,
  timestamp: number,
  accountId: string = 'default'
) {
  saveMessage({
    id,
    account_id: accountId,
    chat_jid: chatJid,
    sender_jid: fromMe ? 'me@s.whatsapp.net' : chatJid,
    sender_name: fromMe ? 'Me' : 'Maya',
    phone_number: fromMe ? null : chatJid.split('@')[0],
    text,
    timestamp,
    from_me: fromMe ? 1 : 0,
    is_read: 1,
    raw_json: null,
  });
}

describe('embedding providers', () => {
  before(() => {
    saveEnv();
    clearEmbeddingEnv();
  });

  after(() => {
    restoreEnv();
  });

  it('produces deterministic normalized local hash embeddings', () => {
    assert.deepEqual(getEmbeddingConfig().provider, 'hash');
    assert.equal(getEmbeddingStatus().model_id, HASH_EMBEDDING_MODEL);
    assert.equal(getEmbeddingStatus().dimensions, HASH_EMBEDDING_DIM);
    assert.equal(embeddingModelId(), HASH_EMBEDDING_MODEL);

    const first = hashEmbedding('Please send the invoice for consulting work');
    const second = hashEmbedding('Please send the invoice for consulting work');
    assert.equal(first.length, HASH_EMBEDDING_DIM);
    assert.deepEqual(first, second);
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
    assert.ok(Math.abs(norm - 1) < 1e-9);

    const empty = hashEmbedding('   ');
    assert.equal(empty.length, HASH_EMBEDDING_DIM);
    assert.equal(empty.every((value) => value === 0), true);
    assert.equal(cosineSimilarity(empty, first), 0);
    assert.ok(Math.abs(cosineSimilarity(first, first) - 1) < 1e-9);
  });

  it('ranks related text above unrelated text and tolerates typos', () => {
    const query = hashEmbedding('invoice for consulting services');
    const related = hashEmbedding('I attached the invoice for the consulting work');
    const typo = hashEmbedding('invoce for consultng services');
    const unrelated = hashEmbedding("Let's grab lunch tomorrow and watch football");
    const relatedScore = cosineSimilarity(query, related);
    const typoScore = cosineSimilarity(query, typo);
    const unrelatedScore = cosineSimilarity(query, unrelated);
    assert.ok(relatedScore > unrelatedScore);
    assert.ok(typoScore > unrelatedScore, 'character n-grams should tolerate small typos');
    assert.ok(relatedScore > 0.15);
  });

  it('calls an OpenAI-compatible embeddings endpoint when configured', async () => {
    const received: Array<{ url: string; auth: string; body: { model: string; input: string[] } }> = [];
    let respondWithError = false;
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        if (respondWithError) {
          res.statusCode = 500;
          res.end('boom');
          return;
        }
        const parsed = JSON.parse(body) as { model: string; input: string[] };
        received.push({
          url: req.url || '',
          auth: String(req.headers.authorization || ''),
          body: parsed,
        });
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            data: parsed.input.map((text, index) => ({
              index,
              embedding: [text.length, index + 1, text.includes('cat') ? 1 : 0, 0.5],
            })),
          })
        );
      });
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      process.env.EMBEDDINGS_PROVIDER = 'openai';
      process.env.EMBEDDINGS_BASE_URL = `http://127.0.0.1:${port}/v1`;
      process.env.EMBEDDINGS_MODEL = 'test-embed-model';
      process.env.EMBEDDINGS_API_KEY = 'test-key';
      assert.equal(embeddingModelId(), 'openai:test-embed-model');
      assert.equal(getEmbeddingConfig().provider, 'openai');

      const single = await embedText('hello');
      assert.equal(single.model, 'openai:test-embed-model');
      assert.deepEqual(single.vector, [5, 1, 0, 0.5]);
      assert.equal(received[0].url, '/v1/embeddings');
      assert.equal(received[0].auth, 'Bearer test-key');
      assert.equal(received[0].body.model, 'test-embed-model');
      assert.deepEqual(received[0].body.input, ['hello']);

      const batch = await embedTexts(['cat', 'dog', 'bird']);
      assert.equal(batch.vectors.length, 3);
      assert.equal(batch.vectors[0][2], 1);
      assert.equal(batch.vectors[1][2], 0);
      assert.equal(received.length, 2);
      assert.deepEqual(received[1].body.input, ['cat', 'dog', 'bird']);

      respondWithError = true;
      await assert.rejects(() => embedText('fail'), /HTTP 500/);
    } finally {
      clearEmbeddingEnv();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('semantic index and search', () => {
  let tmpDir: string;
  const NOW = 1_800_005_000_000;

  before(() => {
    saveEnv();
    clearEmbeddingEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-semantic-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();
    getDatabase().exec('DELETE FROM semantic_embeddings; DELETE FROM messages; DELETE FROM conversation_memories;');
    seedMessage('sem-1', JID_A, 'Please send the invoice for the consulting work by Friday', false, NOW - 5000);
    seedMessage('sem-2', JID_A, 'The invoice is attached, let me know if anything is missing', true, NOW - 4000);
    seedMessage('sem-3', JID_B, 'Want to grab lunch tomorrow?', false, NOW - 3000);
    seedMessage('sem-4', JID_B, 'Flight to Lisbon is booked for July', false, NOW - 2000);
    seedMessage('sem-5', JID_B, '', false, NOW - 1000);
    getDatabase()
      .prepare(
        `INSERT INTO conversation_memories (account_id, chat_jid, note, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        'default',
        JID_A,
        'Maya prefers invoices sent as PDF by email',
        JSON.stringify(['billing', 'maya']),
        NOW - 6000,
        NOW - 6000
      );
  });

  beforeEach(() => {
    clearEmbeddingEnv();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('indexes messages and memories, skips unchanged text and reports progress', async () => {
    const first = await indexSemanticMemory({ limit: 100 });
    assert.equal(first.model, HASH_EMBEDDING_MODEL);
    assert.equal(first.messages_indexed, 4, 'empty-text messages are not indexed');
    assert.equal(first.memories_indexed, 1);
    assert.equal(first.skipped, 0, 'eligible items were all newly indexed');
    assert.equal(first.remaining_messages, 0);
    assert.equal(first.remaining_memories, 0);

    const second = await indexSemanticMemory({ limit: 100 });
    assert.equal(second.messages_indexed, 0);
    assert.equal(second.memories_indexed, 0);
    assert.equal(second.skipped, 5);
    assert.equal(second.remaining_messages, 0);
    assert.equal(second.remaining_memories, 0);

    const stats = semanticMemoryStats('default');
    assert.equal(stats.provider, 'hash');
    assert.equal(stats.indexed_messages, 4);
    assert.equal(stats.indexed_memories, 1);
    assert.equal(stats.eligible_messages, 4);
    assert.equal(stats.eligible_memories, 1);
    assert.equal(stats.remaining_messages, 0);
    assert.equal(stats.remaining_memories, 0);
  });

  it('finds semantically similar messages and memories with filters', async () => {
    const results = await semanticSearch({
      query: 'unpaid invoice for consulting services',
      limit: 5,
      ensureIndex: false,
    });
    assert.equal(results.model, HASH_EMBEDDING_MODEL);
    assert.ok(results.count >= 2);
    assert.equal(results.results[0].text.toLowerCase().includes('invoice'), true);
    assert.ok(results.results.some((item) => item.kind === 'message' && item.message_id === 'sem-1'));
    assert.ok(results.results.some((item) => item.kind === 'message' && item.message_id === 'sem-2'));
    assert.equal(
      results.results.some((item) => item.message_id === 'sem-3'),
      false,
      'lunch message should not match an invoice query'
    );
    for (let index = 1; index < results.results.length; index += 1) {
      assert.ok(results.results[index - 1].score >= results.results[index].score);
    }
    assert.ok(results.results.every((item) => item.score >= 0.08));

    const memoriesOnly = await semanticSearch({
      query: 'invoice by email',
      kinds: ['memory'],
      ensureIndex: false,
    });
    assert.ok(memoriesOnly.count >= 1);
    assert.ok(memoriesOnly.results.every((item) => item.kind === 'memory'));
    const memory = memoriesOnly.results[0];
    assert.equal(memory.kind, 'memory');
    assert.ok(memory.text.includes('invoices sent as PDF'));
    assert.deepEqual(memory.tags, ['billing', 'maya']);
    assert.equal(typeof memory.memory_id, 'number');

    const chatFiltered = await semanticSearch({
      query: 'lunch tomorrow',
      chatJid: JID_B,
      ensureIndex: false,
    });
    assert.ok(chatFiltered.count >= 1);
    assert.ok(chatFiltered.results.every((item) => item.chat_jid === JID_B));
    assert.equal(chatFiltered.results[0].message_id, 'sem-3');

    const accountFiltered = await semanticSearch({
      query: 'invoice',
      accountId: 'other-account',
      ensureIndex: false,
    });
    assert.equal(accountFiltered.count, 0);
    assert.equal(accountFiltered.candidates, 0);
    assert.match(accountFiltered.note || '', /index is empty/i);

    const strict = await semanticSearch({
      query: 'invoice',
      minScore: 0.999,
      ensureIndex: false,
    });
    assert.equal(strict.count, 0);
    assert.match(strict.note || '', /min_score/i);
  });

  it('auto-indexes new messages during search and supports forced reindexing', async () => {
    seedMessage(
      'sem-6',
      JID_A,
      'Invoice reminder: payment for the consulting work is overdue',
      false,
      NOW + 1000
    );
    const auto = await semanticSearch({
      query: 'overdue invoice payment',
      ensureIndex: true,
      limit: 5,
    });
    assert.equal(auto.auto_index?.messages_indexed, 1);
    assert.equal(auto.auto_index?.remaining_messages, 0);
    assert.ok(auto.results.some((item) => item.message_id === 'sem-6'));

    const forced = await indexSemanticMemory({ limit: 100, force: true });
    assert.equal(forced.messages_indexed, 5);
    assert.equal(forced.memories_indexed, 1);
    assert.equal(forced.remaining_messages, 0);

    const stats = semanticMemoryStats('default');
    assert.equal(stats.indexed_messages, 5);
    assert.equal(stats.remaining_messages, 0);
  });
});

describe('semantic memory over MCP and HTTP', () => {
  let tmpDir: string;
  let client: Client;
  let mcpServer: ReturnType<typeof createWhatsAppMcpServer>;
  let httpServer: Server;
  let base: string;

  function textOf(result: { content?: unknown }): string {
    const content = result.content as Array<{ type: string; text?: string }> | undefined;
    return content?.find((block) => block.type === 'text')?.text || '';
  }

  before(async () => {
    saveEnv();
    clearEmbeddingEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-semantic-mcp-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    ensureDirectories();
    getDatabase();
    seedMessage('web-1', JID_A, 'Can you reschedule the dentist appointment?', false, Date.now() - 60_000);
    seedMessage('web-2', JID_B, 'The quarterly budget report is ready', false, Date.now() - 30_000);

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'semantic-test', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), mcpServer.connect(serverTransport)]);

    httpServer = createServerApp().listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  after(async () => {
    await client.close();
    await mcpServer.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('exposes semantic_search and index_semantic_memory over MCP', async () => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 72);

    const indexed = await client.callTool({
      name: 'index_semantic_memory',
      arguments: { limit: 100 },
    });
    assert.notEqual(indexed.isError, true);
    const indexedPayload = JSON.parse(textOf(indexed)) as {
      status: string;
      messages_indexed: number;
      remaining_messages: number;
      stats: { provider: string; indexed_messages: number };
    };
    assert.equal(indexedPayload.status, 'indexed');
    assert.equal(indexedPayload.messages_indexed, 2);
    assert.equal(indexedPayload.remaining_messages, 0);
    assert.equal(indexedPayload.stats.provider, 'hash');

    const search = await client.callTool({
      name: 'semantic_search',
      arguments: { query: 'dentist appointment schedule', limit: 3 },
    });
    assert.notEqual(search.isError, true);
    const searchPayload = JSON.parse(textOf(search)) as {
      count: number;
      model: string;
      results: Array<{ kind: string; message_id?: string; text: string; score: number }>;
    };
    assert.equal(searchPayload.model, HASH_EMBEDDING_MODEL);
    assert.ok(searchPayload.count >= 1);
    assert.equal(searchPayload.results[0].message_id, 'web-1');
    assert.equal(searchPayload.results[0].kind, 'message');

    const empty = await client.callTool({
      name: 'semantic_search',
      arguments: { query: '   ' },
    });
    assert.equal(empty.isError, true);
    assert.match(textOf(empty), /must not be empty/i);

    const badChat = await client.callTool({
      name: 'semantic_search',
      arguments: { query: 'budget', chat: 'No Such Contact' },
    });
    assert.equal(badChat.isError, true);
    assert.match(textOf(badChat), /Could not resolve/);
  });

  it('exposes semantic search, status and indexing over HTTP', async () => {
    const search = await fetch(
      `${base}/api/semantic/search?q=${encodeURIComponent('quarterly budget report')}&limit=2`
    );
    assert.equal(search.status, 200);
    const searchBody = (await search.json()) as {
      count: number;
      results: Array<{ message_id?: string; text: string }>;
    };
    assert.ok(searchBody.count >= 1);
    assert.equal(searchBody.results[0].message_id, 'web-2');

    const status = await fetch(`${base}/api/semantic/status`);
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as {
      provider: string;
      indexed_messages: number;
      remaining_messages: number;
    };
    assert.equal(statusBody.provider, 'hash');
    assert.equal(statusBody.indexed_messages, 2);
    assert.equal(statusBody.remaining_messages, 0);

    const missingQuery = await fetch(`${base}/api/semantic/search`);
    assert.equal(missingQuery.status, 400);
    await missingQuery.arrayBuffer();

    const index = await fetch(`${base}/api/semantic/index`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 10 }),
    });
    assert.equal(index.status, 200);
    const indexBody = (await index.json()) as { status: string; messages_indexed: number };
    assert.equal(indexBody.status, 'indexed');
    assert.equal(indexBody.messages_indexed, 0);
  });
});
