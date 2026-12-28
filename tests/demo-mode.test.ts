import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories, isDemoMode, isWhatsAppInitSkipped } from '../src/config.js';
import { closeDatabase, getDatabase } from '../src/db/index.js';
import { seedDemoDataAsync } from '../src/demo-seed.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { createServerApp } from '../src/server.js';
import { createTask } from '../src/tasks.js';

const MAYA = '15551234567@s.whatsapp.net';
const ENV_KEYS = [
  'STORAGE_DIR',
  'DEMO_MODE',
  'DEMO_SEED_FORCE',
  'SKIP_WHATSAPP_INIT',
  'API_KEY',
  'API_KEYS',
  'CRM_PASSWORD',
  'RATE_LIMIT_RPM',
  'EMBEDDINGS_PROVIDER',
  'EMBEDDINGS_MODEL',
  'EMBEDDINGS_BASE_URL',
  'EMBEDDINGS_API_KEY',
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

function count(sql: string, ...params: unknown[]): number {
  return (getDatabase().prepare(sql).get(...params) as { count: number }).count;
}

describe('read-only demo mode', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-demo-'));
    process.env.STORAGE_DIR = tmpDir;
    process.env.DEMO_MODE = 'true';
    delete process.env.DEMO_SEED_FORCE;
    delete process.env.SKIP_WHATSAPP_INIT;
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    delete process.env.EMBEDDINGS_PROVIDER;
    delete process.env.EMBEDDINGS_MODEL;
    delete process.env.EMBEDDINGS_BASE_URL;
    delete process.env.EMBEDDINGS_API_KEY;
    process.env.RATE_LIMIT_RPM = '0';

    closeDatabase();
    ensureDirectories();
    getDatabase();

    const seed = await seedDemoDataAsync();
    assert.equal(seed.seeded, true);
    assert.equal(seed.messages, 24);
    assert.equal(seed.profiles, 5);
    assert.equal(seed.memories, 4);
    assert.equal(seed.tasks, 4);
    assert.equal(seed.reminders, 2);
    assert.equal(seed.drafts, 2);
    assert.equal(seed.outbox, 1);
    assert.equal(seed.automation_rules, 1);
    assert.equal(seed.embeddings?.indexed_messages, 24);
    assert.equal(seed.embeddings?.indexed_memories, 4);

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'demo-test', version: '1.0.0' });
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

  it('detects demo mode, implies skipped WhatsApp init and seeds only once', async () => {
    assert.equal(isDemoMode(), true);
    assert.equal(isWhatsAppInitSkipped(), true);
    const again = await seedDemoDataAsync();
    assert.equal(again.seeded, false);
    assert.equal(again.messages, 24);
    assert.match(again.reason || '', /already has messages/i);
    assert.equal(count('SELECT COUNT(*) AS count FROM messages'), 24);
    assert.equal(count('SELECT COUNT(*) AS count FROM contact_profiles'), 5);
    assert.equal(count('SELECT COUNT(*) AS count FROM semantic_embeddings'), 28);
  });

  it('allows read tools, exposes seeded data and denies every write tool', async () => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 72);

    const analytics = await client.callTool({
      name: 'get_analytics',
      arguments: { days: 30 },
    });
    assert.notEqual(analytics.isError, true);
    const analyticsPayload = JSON.parse(textOf(analytics)) as {
      messages: { total: number; received: number; sent: number };
      chats: { total: number; awaiting_reply: number };
    };
    assert.equal(analyticsPayload.messages.total, 24);
    assert.equal(analyticsPayload.chats.total, 5);
    assert.ok(analyticsPayload.chats.awaiting_reply >= 1);

    const tasks = await client.callTool({ name: 'list_tasks', arguments: { status: 'active' } });
    assert.notEqual(tasks.isError, true);
    const tasksPayload = JSON.parse(textOf(tasks)) as {
      count: number;
      counts: { open_total: number; overdue: number };
    };
    assert.equal(tasksPayload.count, 3);
    assert.equal(tasksPayload.counts.open_total, 3);
    assert.equal(tasksPayload.counts.overdue, 1);

    const search = await client.callTool({
      name: 'semantic_search',
      arguments: { query: 'invoice for consulting work', limit: 5 },
    });
    assert.notEqual(search.isError, true);
    const searchPayload = JSON.parse(textOf(search)) as {
      count: number;
      auto_index: unknown;
      results: Array<{ text: string; score: number }>;
    };
    assert.ok(searchPayload.count >= 1);
    assert.equal(searchPayload.auto_index, null, 'demo search must not auto-index');
    assert.ok(searchPayload.results.some((item) => item.text.toLowerCase().includes('invoice')));

    const inbox = await client.callTool({ name: 'get_inbox', arguments: {} });
    assert.notEqual(inbox.isError, true);
    const inboxPayload = JSON.parse(textOf(inbox)) as {
      due_reminders_count: number;
      open_tasks_count: number;
      overdue_tasks_count: number;
    };
    assert.ok(inboxPayload.due_reminders_count >= 1);
    assert.equal(inboxPayload.open_tasks_count, 3);
    assert.equal(inboxPayload.overdue_tasks_count, 1);

    const denied = [
      { name: 'send_whatsapp_message', arguments: { recipient_number: MAYA, text: 'blocked' }, scope: 'send' },
      { name: 'schedule_message', arguments: { recipient_number: MAYA, text: 'blocked', in_minutes: 30 }, scope: 'send' },
      { name: 'create_outbound_draft', arguments: { recipient_number: MAYA, text: 'blocked' }, scope: 'draft' },
      { name: 'create_task', arguments: { chat: MAYA, title: 'blocked' }, scope: 'draft' },
      { name: 'update_contact_profile', arguments: { identifier: MAYA, relationship: 'blocked' }, scope: 'draft' },
      { name: 'index_semantic_memory', arguments: { limit: 10 }, scope: 'draft' },
      { name: 'create_automation_rule', arguments: { name: 'blocked', actions: [{ type: 'pin_chat' }] }, scope: 'admin' },
      { name: 'create_webhook', arguments: { url: 'https://example.test/hook' }, scope: 'admin' },
    ];
    for (const entry of denied) {
      const result = await client.callTool({ name: entry.name, arguments: entry.arguments });
      assert.equal(result.isError, true, `${entry.name} should be denied`);
      assert.match(textOf(result), new RegExp(`requires the "${entry.scope}" scope`));
    }
    assert.equal(count("SELECT COUNT(*) AS count FROM chat_tasks WHERE title = 'blocked'"), 0);
    assert.equal(count("SELECT COUNT(*) AS count FROM outbound_drafts WHERE body = 'blocked'"), 0);
  });

  it('does not mutate data from read tools', async () => {
    const unreadBefore = count(
      'SELECT COUNT(*) AS count FROM messages WHERE from_me = 0 AND is_read = 0'
    );
    assert.ok(unreadBefore >= 1);
    const unread = await client.callTool({
      name: 'get_unread_messages',
      arguments: { limit: 50, mark_as_read: true },
    });
    assert.notEqual(unread.isError, true);
    const unreadPayload = JSON.parse(textOf(unread)) as { marked_as_read: boolean; count: number };
    assert.equal(unreadPayload.marked_as_read, false);
    assert.ok(unreadPayload.count >= 1);
    assert.equal(
      count('SELECT COUNT(*) AS count FROM messages WHERE from_me = 0 AND is_read = 0'),
      unreadBefore
    );

    const profilesBefore = count('SELECT COUNT(*) AS count FROM contact_profiles');
    const profile = await client.callTool({
      name: 'get_contact_profile',
      arguments: { identifier: 'Unknown Person Zzz' },
    });
    assert.notEqual(profile.isError, true);
    assert.equal(JSON.parse(textOf(profile)).profile, null);
    const brief = await client.callTool({
      name: 'get_writing_brief',
      arguments: { identifier: 'Unknown Person Zzz' },
    });
    assert.notEqual(brief.isError, true);
    assert.equal(JSON.parse(textOf(brief)).profile, null);
    assert.equal(count('SELECT COUNT(*) AS count FROM contact_profiles'), profilesBefore);
  });

  it('serves read-only REST, blocks mutations/setup/QR and injects the demo UI flag', async () => {
    const session = await fetch(`${base}/api/auth/session`);
    assert.deepEqual(await session.json(), {
      auth_required: false,
      authenticated: true,
      demo_mode: true,
    });

    const shell = await fetch(`${base}/profiles`);
    assert.equal(shell.status, 200);
    const html = await shell.text();
    assert.match(html, /window\.__DEMO_MODE__ = true/);

    const setup = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'demo-password-123' }),
    });
    assert.equal(setup.status, 403);
    assert.match(((await setup.json()) as { error: string }).error, /read-only/i);

    const createTaskResponse = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat: MAYA, title: 'Should not be created' }),
    });
    assert.equal(createTaskResponse.status, 403);
    assert.deepEqual(await createTaskResponse.json(), { error: 'Demo mode is read-only.' });

    const outboxMutation = await fetch(`${base}/api/outbox/outbox_does_not_exist/cancel`, {
      method: 'POST',
    });
    assert.equal(outboxMutation.status, 403);
    await outboxMutation.arrayBuffer();
    assert.equal(count("SELECT COUNT(*) AS count FROM chat_tasks WHERE title = 'Should not be created'"), 0);

    const tasks = await fetch(`${base}/api/tasks?status=active`);
    assert.equal(tasks.status, 200);
    assert.ok(((await tasks.json()) as { count: number }).count >= 3);

    const analytics = await fetch(`${base}/api/analytics?days=30`);
    assert.equal(analytics.status, 200);
    assert.equal(((await analytics.json()) as { messages: { total: number } }).messages.total, 24);

    const search = await fetch(
      `${base}/api/semantic/search?q=${encodeURIComponent('invoice consulting')}`
    );
    assert.equal(search.status, 200);
    assert.ok(((await search.json()) as { count: number }).count >= 1);

    const qr = await fetch(`${base}/qr`, { redirect: 'manual' });
    assert.equal(qr.status, 302);
    assert.equal(qr.headers.get('location'), '/profiles');
    await qr.arrayBuffer();

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { demo_mode: boolean; outbox: { pending: number } };
    assert.equal(healthBody.demo_mode, true);
    assert.equal(typeof healthBody.outbox.pending, 'number');
  });

  it('supports a private demo requiring CRM_PASSWORD login', async () => {
    const previous = process.env.CRM_PASSWORD;
    process.env.CRM_PASSWORD = 'demo-password-123';
    try {
      const session = await fetch(`${base}/api/auth/session`);
      assert.deepEqual(await session.json(), {
        auth_required: true,
        authenticated: false,
        demo_mode: true,
      });

      const anonymous = await fetch(`${base}/api/tasks`);
      assert.equal(anonymous.status, 401);
      await anonymous.arrayBuffer();

      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'demo-password-123' }),
      });
      assert.equal(login.status, 200);
      const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
      await login.arrayBuffer();

      const withCookie = await fetch(`${base}/api/tasks`, { headers: { cookie } });
      assert.equal(withCookie.status, 200);
      await withCookie.arrayBuffer();

      const mutation = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ chat: MAYA, title: 'Still blocked with cookie' }),
      });
      assert.equal(mutation.status, 403);
      await mutation.arrayBuffer();
    } finally {
      if (previous === undefined) delete process.env.CRM_PASSWORD;
      else process.env.CRM_PASSWORD = previous;
    }
  });

  it('resets the demo workspace with force', async () => {
    createTask({
      accountId: 'default',
      chatJid: MAYA,
      title: 'Temporary extra task',
      createdBy: 'test',
    });
    assert.equal(count('SELECT COUNT(*) AS count FROM chat_tasks'), 5);
    const reseeded = await seedDemoDataAsync({ force: true });
    assert.equal(reseeded.seeded, true);
    assert.equal(reseeded.messages, 24);
    assert.equal(reseeded.tasks, 4);
    assert.equal(reseeded.embeddings?.indexed_messages, 24);
    assert.equal(count('SELECT COUNT(*) AS count FROM chat_tasks'), 4);
    assert.equal(count("SELECT COUNT(*) AS count FROM chat_tasks WHERE title = 'Temporary extra task'"), 0);
    assert.equal(count('SELECT COUNT(*) AS count FROM messages'), 24);
  });
});
