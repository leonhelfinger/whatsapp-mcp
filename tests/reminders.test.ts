import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import {
  cancelReminder,
  completeReminder,
  countDueReminders,
  createReminder,
  getReminder,
  listReminders,
  refreshReminders,
} from '../src/reminders.js';
import { createServerApp } from '../src/server.js';

const JID = '15550002222@s.whatsapp.net';
const ENV_KEYS = [
  'STORAGE_DIR',
  'API_KEY',
  'API_KEYS',
  'CRM_PASSWORD',
  'RATE_LIMIT_RPM',
  'QUIET_HOURS_START',
  'QUIET_HOURS_END',
  'QUIET_HOURS_TZ',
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

function clearQuietEnv(): void {
  delete process.env.QUIET_HOURS_START;
  delete process.env.QUIET_HOURS_END;
  delete process.env.QUIET_HOURS_TZ;
}

describe('reminder store', () => {
  let tmpDir: string;

  before(() => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reminders-'));
    process.env.STORAGE_DIR = tmpDir;
    clearQuietEnv();
    closeDatabase();
    ensureDirectories();
    getDatabase();
  });

  beforeEach(() => {
    getDatabase().exec('DELETE FROM reminders; DELETE FROM messages;');
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('creates a reminder and only becomes due at the scheduled time', () => {
    const now = 1_800_002_000_000;
    assert.throws(
      () => createReminder({ accountId: 'default', message: '   ', dueAt: now + 60_000, now }),
      /non-empty message/
    );
    assert.throws(
      () => createReminder({ accountId: 'default', message: 'Past', dueAt: now - 1, now }),
      /future/
    );
    const reminder = createReminder({
      accountId: 'default',
      message: 'Follow up with Maya',
      dueAt: now + 60 * 60_000,
      createdBy: 'assistant',
      now,
    });
    assert.match(reminder.id, /^rem_[a-f0-9]+$/);
    assert.equal(reminder.status, 'pending');
    assert.equal(reminder.condition, 'time');
    assert.equal(reminder.due_at, now + 60 * 60_000);
    assert.equal(reminder.created_by, 'assistant');

    assert.equal(refreshReminders(now + 60_000).due, 0);
    assert.equal(getReminder(reminder.id)?.status, 'pending');
    assert.equal(refreshReminders(reminder.due_at).due, 1);
    const due = getReminder(reminder.id)!;
    assert.equal(due.status, 'due');
    assert.equal(due.triggered_at, reminder.due_at);
    assert.equal(countDueReminders(undefined, reminder.due_at), 1);

    const done = completeReminder(reminder.id, reminder.due_at + 1000);
    assert.equal(done.status, 'done');
    assert.equal(done.completed_at, reminder.due_at + 1000);
    assert.equal(completeReminder(reminder.id, reminder.due_at + 2000).status, 'done');
    assert.equal(countDueReminders(undefined, reminder.due_at + 2000), 0);
  });

  it('cancels reminders and refuses invalid transitions', () => {
    const now = 1_800_002_100_000;
    const reminder = createReminder({
      accountId: 'default',
      message: 'Cancel me',
      dueAt: now + 60_000,
      now,
    });
    const cancelled = cancelReminder(reminder.id, now + 1000);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelReminder(reminder.id, now + 2000).status, 'cancelled');
    assert.throws(() => completeReminder(reminder.id, now + 3000), /cannot be completed/);
    assert.equal(refreshReminders(now + 120_000).due, 0);
  });

  it('satisfies a no-reply reminder when an inbound message arrives', () => {
    const now = 1_800_002_200_000;
    const reminder = createReminder({
      accountId: 'default',
      chatJid: JID,
      chatName: 'Maya',
      message: 'Remind me if Maya has not replied',
      dueAt: now + 24 * 60 * 60_000,
      condition: 'no_reply',
      now,
    });
    assert.equal(reminder.condition, 'no_reply');
    assert.equal(refreshReminders(now + 60_000).satisfied, 0);

    // An outbound message does not satisfy the reminder.
    saveMessage({
      id: 'rem-outbound',
      account_id: 'default',
      chat_jid: JID,
      sender_jid: 'me@s.whatsapp.net',
      sender_name: 'Me',
      phone_number: null,
      text: 'Hello?',
      timestamp: now + 90_000,
      from_me: 1,
      is_read: 1,
      raw_json: null,
    });
    assert.equal(refreshReminders(now + 100_000).satisfied, 0);

    // An inbound reply does, even before the due time.
    saveMessage({
      id: 'rem-inbound',
      account_id: 'default',
      chat_jid: JID,
      sender_jid: JID,
      sender_name: 'Maya',
      phone_number: '15550002222',
      text: 'Yes, tomorrow works!',
      timestamp: now + 120_000,
      from_me: 0,
      is_read: 0,
      raw_json: null,
    });
    const result = refreshReminders(now + 130_000);
    assert.equal(result.satisfied, 1);
    const satisfied = getReminder(reminder.id)!;
    assert.equal(satisfied.status, 'satisfied');
    assert.equal(satisfied.completed_at, now + 130_000);
    assert.equal(refreshReminders(now + 2 * 24 * 60 * 60_000).due, 0);
  });

  it('makes a no-reply reminder due when no reply arrives', () => {
    const now = 1_800_002_300_000;
    const reminder = createReminder({
      accountId: 'default',
      chatJid: JID,
      message: 'No reply check',
      dueAt: now + 60 * 60_000,
      condition: 'no_reply',
      now,
    });
    assert.equal(refreshReminders(now + 60_000).satisfied, 0);
    assert.equal(refreshReminders(reminder.due_at).due, 1);
    assert.equal(getReminder(reminder.id)?.status, 'due');

    assert.throws(
      () => createReminder({
        accountId: 'default',
        message: 'No chat',
        dueAt: now + 60_000,
        condition: 'no_reply',
        now,
      }),
      /needs a chat/
    );
  });

  it('lists active reminders first and supports status filters', () => {
    const now = 1_800_002_400_000;
    const later = createReminder({
      accountId: 'default',
      message: 'Later reminder',
      dueAt: now + 2 * 60 * 60_000,
      now,
    });
    const soon = createReminder({
      accountId: 'default',
      message: 'Due reminder',
      dueAt: now + 60_000,
      now,
    });
    const done = createReminder({
      accountId: 'default',
      message: 'Done reminder',
      dueAt: now + 60 * 60_000,
      now,
    });
    completeReminder(done.id, now);

    const all = listReminders({ now: now + 120_000 });
    assert.ok(all.some((reminder) => reminder.id === soon.id));
    assert.ok(all.some((reminder) => reminder.id === later.id));
    assert.equal(getReminder(soon.id)?.status, 'due');
    const active = listReminders({ status: 'active', now: now + 120_000 });
    assert.ok(active.every((reminder) => reminder.status === 'pending' || reminder.status === 'due'));
    assert.equal(active[0].status, 'due');
    assert.equal(listReminders({ status: 'done', now: now + 120_000 }).some((r) => r.id === done.id), true);
    const dueOnly = listReminders({ status: 'due', now: now + 120_000 });
    assert.ok(dueOnly.some((reminder) => reminder.id === soon.id));
  });
});

describe('reminders and inbox over MCP/HTTP', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reminder-mcp-'));
    process.env.STORAGE_DIR = tmpDir;
    clearQuietEnv();
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    ensureDirectories();
    getDatabase();

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'reminder-test', version: '1.0.0' });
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

  it('creates, lists, completes and cancels reminders over MCP', async () => {
    const created = await client.callTool({
      name: 'create_reminder',
      arguments: { message: 'Check in with Maya', in_minutes: 60, recipient: JID, if_no_reply: true },
    });
    assert.notEqual(created.isError, true);
    const payload = JSON.parse(textOf(created)) as {
      status: string;
      reminder: { reminder_id: string; status: string; condition: string; chat_jid: string };
    };
    assert.equal(payload.status, 'created');
    assert.equal(payload.reminder.status, 'pending');
    assert.equal(payload.reminder.condition, 'no_reply');
    assert.equal(payload.reminder.chat_jid, JID);

    const listed = await client.callTool({
      name: 'list_reminders',
      arguments: { status: 'active' },
    });
    const listPayload = JSON.parse(textOf(listed)) as {
      due_count: number;
      reminders: Array<{ reminder_id: string }>;
    };
    assert.equal(listPayload.due_count, 0);
    assert.ok(listPayload.reminders.some((reminder) => reminder.reminder_id === payload.reminder.reminder_id));

    const completed = await client.callTool({
      name: 'complete_reminder',
      arguments: { reminder_id: payload.reminder.reminder_id },
    });
    assert.notEqual(completed.isError, true);
    assert.equal(JSON.parse(textOf(completed)).status, 'done');

    const second = await client.callTool({
      name: 'create_reminder',
      arguments: { message: 'Cancel me', in_minutes: 30 },
    });
    const secondId = (JSON.parse(textOf(second)) as { reminder: { reminder_id: string } }).reminder
      .reminder_id;
    const cancelled = await client.callTool({
      name: 'cancel_reminder',
      arguments: { reminder_id: secondId },
    });
    assert.notEqual(cancelled.isError, true);
    assert.equal(JSON.parse(textOf(cancelled)).status, 'cancelled');

    const bad = await client.callTool({
      name: 'create_reminder',
      arguments: { message: 'No chat', in_minutes: 30, if_no_reply: true },
    });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /requires a recipient chat/i);
  });

  it('surfaces due reminders in get_inbox and over /api/reminders', async () => {
    const realNow = Date.now();
    const dueReminder = createReminder({
      accountId: 'default',
      message: 'Due right now',
      dueAt: realNow - 1000,
      now: realNow - 120_000,
      createdBy: 'tester',
    });

    const inbox = await client.callTool({ name: 'get_inbox', arguments: {} });
    assert.notEqual(inbox.isError, true);
    const inboxPayload = JSON.parse(textOf(inbox)) as {
      due_reminders_count: number;
      due_reminders: Array<{ reminder_id: string; message: string }>;
    };
    assert.ok(inboxPayload.due_reminders_count >= 1);
    assert.ok(
      inboxPayload.due_reminders.some(
        (reminder) => reminder.reminder_id === dueReminder.id && reminder.message === 'Due right now'
      )
    );

    const list = await fetch(`${base}/api/reminders?status=due`);
    assert.equal(list.status, 200);
    const listPayload = (await list.json()) as {
      due_count: number;
      reminders: Array<{ reminder_id: string; status: string }>;
    };
    assert.ok(listPayload.due_count >= 1);
    assert.ok(listPayload.reminders.some((reminder) => reminder.reminder_id === dueReminder.id));

    const complete = await fetch(`${base}/api/reminders/${dueReminder.id}/complete`, {
      method: 'POST',
    });
    assert.equal(complete.status, 200);
    assert.equal(((await complete.json()) as { status: string }).status, 'done');
    assert.equal(getReminder(dueReminder.id)?.status, 'done');

    const missing = await fetch(`${base}/api/reminders/rem_does_not_exist/complete`, {
      method: 'POST',
    });
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
  });
});
