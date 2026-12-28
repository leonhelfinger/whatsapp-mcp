import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase } from '../src/db/index.js';
import { emitAppEvent, initEventBridge } from '../src/events.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { initPushSubscriptions } from '../src/push-subscriptions.js';
import { createServerApp } from '../src/server.js';

const JID = '15550004444@s.whatsapp.net';
const OTHER_JID = '15550005555@s.whatsapp.net';
const ENV_KEYS = ['STORAGE_DIR', 'API_KEY', 'API_KEYS', 'CRM_PASSWORD', 'RATE_LIMIT_RPM', 'PUBLIC_URL'];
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

interface PushData {
  event: string;
  id: string;
  type: string;
  account_id: string | null;
  chat_jid: string | null;
  data: Record<string, unknown>;
}

async function waitFor(predicate: () => boolean, timeoutMs: number = 2000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

function textOf(result: { content?: unknown }): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return content?.find((block) => block.type === 'text')?.text || '';
}

describe('MCP push subscriptions and webhook tools', () => {
  let tmpDir: string;
  let client: Client;
  let mcpServer: ReturnType<typeof createWhatsAppMcpServer>;
  let httpServer: Server;
  let base: string;

  before(async () => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-push-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    ensureDirectories();
    getDatabase();
    initEventBridge();
    initPushSubscriptions();

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'push-test', version: '1.0.0' });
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

  it('pushes matching events as MCP logging notifications and respects filters', async () => {
    const notifications: PushData[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      const params = notification.params;
      if (params.logger === 'whatsapp-mcp') {
        notifications.push(params.data as unknown as PushData);
      }
    });

    const subscribed = await client.callTool({
      name: 'subscribe_events',
      arguments: { events: ['message.received', 'draft.sent'] },
    });
    assert.notEqual(subscribed.isError, true);
    const subPayload = JSON.parse(textOf(subscribed)) as {
      status: string;
      events: string[];
      account_id: string;
      logger: string;
    };
    assert.equal(subPayload.status, 'subscribed');
    assert.deepEqual(subPayload.events, ['message.received', 'draft.sent']);
    assert.equal(subPayload.account_id, 'default');
    assert.equal(subPayload.logger, 'whatsapp-mcp');

    emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: JID,
      data: { message_id: 'push-1', text: 'Push hello', from_me: false },
    });
    assert.equal(await waitFor(() => notifications.length === 1), true, 'expected a push notification');
    assert.equal(notifications[0].event, 'whatsapp_event');
    assert.equal(notifications[0].type, 'message.received');
    assert.equal(notifications[0].chat_jid, JID);
    assert.equal(notifications[0].data.text, 'Push hello');
    assert.match(notifications[0].id, /^evt_[a-f0-9]+$/);

    // Unsubscribed event type is not pushed.
    emitAppEvent('outbox.sent', { account_id: 'default', data: { outbox_id: 'outbox_x' } });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(notifications.length, 1);

    emitAppEvent('draft.sent', { account_id: 'default', data: { draft_id: 'draft_x' } });
    assert.equal(await waitFor(() => notifications.length === 2), true);
    assert.equal(notifications[1].type, 'draft.sent');
    assert.equal(notifications[1].data.draft_id, 'draft_x');

    // Wildcard filter matches all event types.
    await client.callTool({ name: 'unsubscribe_events', arguments: {} });
    const all = await client.callTool({
      name: 'subscribe_events',
      arguments: { events: ['outbox.*'] },
    });
    assert.equal(JSON.parse(textOf(all)).status, 'subscribed');
    emitAppEvent('outbox.sent', { account_id: 'default', data: { outbox_id: 'outbox_y' } });
    assert.equal(await waitFor(() => notifications.length === 3), true);
    assert.equal(notifications[2].type, 'outbox.sent');

    const current = await client.callTool({ name: 'get_event_subscription', arguments: {} });
    const currentPayload = JSON.parse(textOf(current)) as {
      subscribed: boolean;
      events: string[];
      available_event_types: string[];
    };
    assert.equal(currentPayload.subscribed, true);
    assert.deepEqual(currentPayload.events, ['outbox.*']);
    assert.ok(currentPayload.available_event_types.includes('message.received'));
    assert.ok(currentPayload.available_event_types.includes('reminder.due'));

    const unsubscribed = await client.callTool({ name: 'unsubscribe_events', arguments: {} });
    assert.equal(JSON.parse(textOf(unsubscribed)).status, 'unsubscribed');
    emitAppEvent('outbox.sent', { account_id: 'default', data: { outbox_id: 'outbox_z' } });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(notifications.length, 3);
    const none = await client.callTool({ name: 'get_event_subscription', arguments: {} });
    assert.equal(JSON.parse(textOf(none)).subscribed, false);
  });

  it('filters pushes by account and chat, and validates event names', async () => {
    const notifications: PushData[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      if (notification.params.logger === 'whatsapp-mcp') {
        notifications.push(notification.params.data as unknown as PushData);
      }
    });

    const subscribed = await client.callTool({
      name: 'subscribe_events',
      arguments: { events: ['message.received'], account: 'default', chat: JID },
    });
    assert.notEqual(subscribed.isError, true);
    const payload = JSON.parse(textOf(subscribed)) as { chat_jid: string };
    assert.equal(payload.chat_jid, JID);

    emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: OTHER_JID,
      data: { text: 'Other chat' },
    });
    emitAppEvent('message.received', {
      account_id: 'other-account',
      chat_jid: JID,
      data: { text: 'Other account' },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(notifications.length, 0);

    emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: JID,
      data: { text: 'Right chat' },
    });
    assert.equal(await waitFor(() => notifications.length === 1), true);
    assert.equal(notifications[0].data.text, 'Right chat');
    await client.callTool({ name: 'unsubscribe_events', arguments: {} });

    const badEvent = await client.callTool({
      name: 'subscribe_events',
      arguments: { events: ['bogus.event'] },
    });
    assert.equal(badEvent.isError, true);
    assert.match(textOf(badEvent), /Unknown event/);

    const badChat = await client.callTool({
      name: 'subscribe_events',
      arguments: { events: ['message.received'], chat: 'No Such Contact' },
    });
    assert.equal(badChat.isError, true);
    assert.match(textOf(badChat), /Could not resolve/);
  });

  it('manages webhook endpoints through admin MCP tools', async () => {
    const created = await client.callTool({
      name: 'create_webhook',
      arguments: {
        url: 'https://example.test/hook',
        events: ['message.received', 'draft.sent'],
        description: 'Example receiver',
      },
    });
    assert.notEqual(created.isError, true);
    const createdPayload = JSON.parse(textOf(created)) as {
      status: string;
      webhook: { id: string; secret: string; has_secret: boolean; events: string[] };
      verification: { header: string };
    };
    assert.equal(createdPayload.status, 'created');
    assert.match(createdPayload.webhook.secret, /^whsec_/);
    assert.equal(createdPayload.webhook.has_secret, true);
    assert.deepEqual(createdPayload.webhook.events, ['message.received', 'draft.sent']);
    assert.equal(createdPayload.verification.header, 'X-Webhook-Signature');

    const listed = await client.callTool({ name: 'list_webhooks', arguments: {} });
    const listPayload = JSON.parse(textOf(listed)) as {
      count: number;
      webhooks: Array<{ id: string; secret?: string; has_secret: boolean }>;
    };
    assert.equal(listPayload.count, 1);
    assert.equal(listPayload.webhooks[0].secret, undefined);
    assert.equal(listPayload.webhooks[0].has_secret, true);

    const updated = await client.callTool({
      name: 'update_webhook',
      arguments: { webhook_id: createdPayload.webhook.id, enabled: false, events: ['message.*'] },
    });
    assert.notEqual(updated.isError, true);
    const updatedPayload = JSON.parse(textOf(updated)) as {
      webhook: { enabled: boolean; events: string[] };
    };
    assert.equal(updatedPayload.webhook.enabled, false);
    assert.deepEqual(updatedPayload.webhook.events, ['message.*']);

    const deliveries = await client.callTool({
      name: 'list_webhook_deliveries',
      arguments: { webhook_id: createdPayload.webhook.id },
    });
    assert.notEqual(deliveries.isError, true);
    assert.equal(JSON.parse(textOf(deliveries)).count, 0);

    const invalid = await client.callTool({
      name: 'create_webhook',
      arguments: { url: 'ftp://example.test/hook' },
    });
    assert.equal(invalid.isError, true);
    assert.match(textOf(invalid), /http or https/);

    const deleted = await client.callTool({
      name: 'delete_webhook',
      arguments: { webhook_id: createdPayload.webhook.id },
    });
    assert.notEqual(deleted.isError, true);
    assert.equal(JSON.parse(textOf(deleted)).status, 'deleted');
    const afterDelete = await client.callTool({ name: 'list_webhooks', arguments: {} });
    assert.equal(JSON.parse(textOf(afterDelete)).count, 0);
  });

  it('pushes events over a real Streamable HTTP MCP session', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: {} },
    });
    const httpClient = new Client({ name: 'http-push-test', version: '1.0.0' });
    const notifications: PushData[] = [];
    httpClient.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      if (notification.params.logger === 'whatsapp-mcp') {
        notifications.push(notification.params.data as unknown as PushData);
      }
    });
    await httpClient.connect(transport);
    try {
      const subscribed = await httpClient.callTool({
        name: 'subscribe_events',
        arguments: { events: ['message.received'] },
      });
      assert.notEqual(subscribed.isError, true);

      emitAppEvent('message.received', {
        account_id: 'default',
        chat_jid: JID,
        data: { message_id: 'http-push-1', text: 'Hello over HTTP' },
      });
      const received = await waitFor(() => notifications.length >= 1, 3000);
      assert.equal(received, true, 'expected an MCP notification over Streamable HTTP');
      const push = notifications.find((item) => item.data.message_id === 'http-push-1');
      assert.ok(push);
      assert.equal(push?.type, 'message.received');
      assert.equal(push?.data.text, 'Hello over HTTP');
    } finally {
      await httpClient.close();
    }
  });
});
