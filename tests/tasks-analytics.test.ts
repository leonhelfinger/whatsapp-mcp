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
import {
  getAnalytics,
  maybeRecordHealthSnapshot,
  recordHealthSnapshot,
} from '../src/analytics.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { createOutboundDraft } from '../src/outbound-drafts.js';
import { enqueueOutbox } from '../src/outbound-outbox.js';
import { rebuildContactProfile } from '../src/profiles/index.js';
import { createReminder } from '../src/reminders.js';
import { createServerApp } from '../src/server.js';
import {
  completeTask,
  countOpenTasks,
  countOverdueTasks,
  countTasksByStatus,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  updateTask,
} from '../src/tasks.js';

const JID_A = '15550006661@s.whatsapp.net';
const JID_B = '15550006662@s.whatsapp.net';
const JID_C = '15550006663@s.whatsapp.net';
const JID_D = '15550006664@s.whatsapp.net';
const ENV_KEYS = ['STORAGE_DIR', 'API_KEY', 'API_KEYS', 'CRM_PASSWORD', 'RATE_LIMIT_RPM'];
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

function message(
  id: string,
  chatJid: string,
  fromMe: boolean,
  timestamp: number,
  text: string,
  isRead: boolean = true
) {
  return {
    id,
    account_id: 'default',
    chat_jid: chatJid,
    sender_jid: fromMe ? 'me@s.whatsapp.net' : chatJid,
    sender_name: fromMe ? 'Me' : 'Maya',
    phone_number: fromMe ? null : chatJid.split('@')[0],
    text,
    timestamp,
    from_me: fromMe ? 1 : 0,
    is_read: isRead ? 1 : 0,
    raw_json: null,
  };
}

describe('thread task store', () => {
  let tmpDir: string;

  before(() => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tasks-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();
  });

  beforeEach(() => {
    getDatabase().exec('DELETE FROM chat_tasks;');
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('creates tasks attached to a chat with due dates and assignees', () => {
    const now = 1_800_003_000_000;
    assert.throws(
      () => createTask({ accountId: 'default', chatJid: JID_A, title: '   ', now }),
      /non-empty title/
    );
    assert.throws(
      () => createTask({ accountId: 'default', chatJid: 'not-a-jid', title: 'x', now }),
      /resolved chat JID/
    );

    const overdue = createTask({
      accountId: 'default',
      chatJid: JID_A,
      chatName: 'Maya',
      title: 'Send invoice',
      notes: 'Include line items',
      dueAt: now - 60_000,
      assignedTo: 'Leon',
      createdBy: 'assistant',
      now,
    });
    assert.match(overdue.id, /^task_[a-f0-9]+$/);
    assert.equal(overdue.status, 'open');
    assert.equal(overdue.chat_jid, JID_A);
    assert.equal(overdue.assigned_to, 'Leon');
    assert.equal(overdue.created_by, 'assistant');

    const future = createTask({
      accountId: 'default',
      chatJid: JID_A,
      title: 'Book restaurant',
      dueAt: now + 60 * 60_000,
      now,
    });
    const noDue = createTask({
      accountId: 'default',
      chatJid: JID_B,
      title: 'Ask about the contract',
      now,
    });
    const done = createTask({
      accountId: 'default',
      chatJid: JID_A,
      title: 'Already handled',
      now,
    });
    completeTask(done.id, now + 1000);

    const open = listTasks({ status: 'open', now });
    assert.equal(open.length, 3);
    assert.equal(open[0].id, overdue.id, 'earliest due open task comes first');
    assert.equal(open.some((task) => task.id === done.id), false);

    const overdueOnly = listTasks({ status: 'overdue', now });
    assert.deepEqual(overdueOnly.map((task) => task.id), [overdue.id]);
    assert.equal(listTasks({ status: 'completed', now })[0].id, done.id);
    assert.equal(listTasks({ chatJid: JID_B, now }).length, 1);
    assert.equal(listTasks({ chatJid: JID_A, status: 'active', now }).length, 2);
    assert.equal(listTasks({ status: 'all', now }).length, 4);

    assert.equal(countOpenTasks('default', now), 3);
    assert.equal(countOverdueTasks('default', now), 1);
    assert.deepEqual(countTasksByStatus('default'), { open: 3, done: 1, cancelled: 0 });
    assert.equal(listTasks({ now }).length, 4, 'default status is all');
    assert.equal(future.assigned_to, null);
    assert.equal(noDue.due_at, null);
  });

  it('updates, reopens, completes and deletes tasks', () => {
    const now = 1_800_003_100_000;
    const task = createTask({
      accountId: 'default',
      chatJid: JID_A,
      title: 'Initial title',
      notes: 'Initial notes',
      now,
    });
    const updated = updateTask(task.id, {
      title: 'Updated title',
      notes: null,
      dueAt: now + 60_000,
      assignedTo: 'Agent B',
      now: now + 1000,
    });
    assert.equal(updated.title, 'Updated title');
    assert.equal(updated.notes, null);
    assert.equal(updated.due_at, now + 60_000);
    assert.equal(updated.assigned_to, 'Agent B');
    assert.equal(updated.completed_at, null);
    assert.throws(() => updateTask(task.id, { title: '  ', now }), /non-empty title/);

    const done = completeTask(task.id, now + 2000);
    assert.equal(done.status, 'done');
    assert.equal(done.completed_at, now + 2000);
    assert.equal(completeTask(task.id, now + 3000).completed_at, now + 2000);

    const reopened = updateTask(task.id, { status: 'open', now: now + 4000 });
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.completed_at, null);
    assert.equal(updateTask(task.id, { dueAt: null, now }).due_at, null);

    const cancelled = updateTask(task.id, { status: 'cancelled', now: now + 5000 });
    assert.equal(cancelled.status, 'cancelled');
    assert.throws(() => completeTask(task.id, now + 6000), /cancelled and cannot be completed/);

    assert.equal(deleteTask(task.id), true);
    assert.equal(getTask(task.id), null);
    assert.equal(deleteTask(task.id), false);
    assert.throws(() => updateTask('task_missing', { title: 'x' }), /not found/);
  });
});

describe('analytics and health snapshots', () => {
  let tmpDir: string;
  const NOW = Date.UTC(2026, 5, 15, 12, 0);
  const DAY = 24 * 60 * 60 * 1000;
  const MIN = 60_000;

  before(() => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-analytics-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();

    const rows = [
      message('ana-1', JID_A, false, NOW - 10 * DAY, 'Hello', false),
      message('ana-2', JID_A, true, NOW - 10 * DAY + 15 * MIN, 'Hi Maya'),
      message('ana-3', JID_A, false, NOW - 9 * DAY, 'Question one', false),
      message('ana-4', JID_A, false, NOW - 9 * DAY + 5 * MIN, 'Question two', false),
      message('ana-5', JID_A, true, NOW - 9 * DAY + 35 * MIN, 'Answer'),
      message('ana-6', JID_A, false, NOW - 2 * DAY, 'Still waiting', false),
      message('ana-7', JID_B, true, NOW - 4 * DAY, 'Outbound only'),
      message('ana-old', JID_C, false, NOW - 45 * DAY, 'Old unanswered', false),
    ];
    for (const row of rows) saveMessage(row);
    rebuildContactProfile(JID_A, { accountId: 'default' });
    getDatabase()
      .prepare('UPDATE contact_profiles SET needs_ai_refresh = 1, pending_new_messages = 2 WHERE jid = ?')
      .run(JID_A);
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('computes message totals, daily series and first-response times', () => {
    const analytics = getAnalytics({ days: 30, now: NOW });
    assert.equal(analytics.account_id, 'all');
    assert.equal(analytics.period.days, 30);
    assert.equal(analytics.messages.received, 4);
    assert.equal(analytics.messages.sent, 3);
    assert.equal(analytics.messages.total, 7);
    assert.ok(analytics.messages.daily.length >= 30);
    const dailyTotal = analytics.messages.daily.reduce(
      (sum, day) => sum + day.received + day.sent,
      0
    );
    assert.equal(dailyTotal, 7);

    const dayTenAgo = new Date(NOW - 10 * DAY).toISOString().slice(0, 10);
    const dayNineAgo = new Date(NOW - 9 * DAY).toISOString().slice(0, 10);
    const dayTwoAgo = new Date(NOW - 2 * DAY).toISOString().slice(0, 10);
    const bucket10 = analytics.messages.daily.find((day) => day.date === dayTenAgo);
    assert.deepEqual(bucket10, { date: dayTenAgo, received: 1, sent: 1 });
    const bucket9 = analytics.messages.daily.find((day) => day.date === dayNineAgo);
    assert.deepEqual(bucket9, { date: dayNineAgo, received: 2, sent: 1 });
    const bucket2 = analytics.messages.daily.find((day) => day.date === dayTwoAgo);
    assert.deepEqual(bucket2, { date: dayTwoAgo, received: 1, sent: 0 });

    assert.equal(analytics.response_times.inbound_bursts, 3);
    assert.equal(analytics.response_times.answered_bursts, 2);
    assert.equal(analytics.response_times.average_minutes, 25);
    assert.equal(analytics.response_times.median_minutes, 25);
    assert.equal(analytics.response_times.p90_minutes, 33);
    assert.equal(analytics.response_times.response_rate, 66.7);
    assert.ok(analytics.insights.some((line) => line.includes('Median first reply was 25 min')));
  });

  it('computes chat health, busiest chats and profile queue stats', () => {
    const analytics = getAnalytics({ days: 30, now: NOW });
    assert.equal(analytics.chats.total, 3);
    assert.equal(analytics.chats.active_7d, 2);
    assert.equal(analytics.chats.awaiting_reply, 2);
    assert.equal(analytics.chats.stale_7d, 1);
    assert.equal(analytics.chats.stale_30d, 1);
    assert.equal(analytics.chats.unread_messages, 5);

    assert.equal(analytics.busiest_chats.length, 2);
    assert.equal(analytics.busiest_chats[0].chat_jid, JID_A);
    assert.equal(analytics.busiest_chats[0].total, 6);
    assert.equal(analytics.busiest_chats[0].sent, 2);
    assert.equal(analytics.busiest_chats[0].received, 4);
    assert.equal(analytics.busiest_chats[1].chat_jid, JID_B);
    assert.equal(analytics.busiest_chats[1].total, 1);

    assert.ok(analytics.profiles.total >= 1);
    assert.ok(analytics.profiles.needs_ai_refresh >= 1);
    assert.ok(analytics.profiles.with_pending_messages >= 1);
  });

  it('filters by period and account', () => {
    const short = getAnalytics({ days: 5, now: NOW });
    assert.equal(short.messages.total, 2);
    assert.equal(short.messages.received, 1);
    assert.equal(short.messages.sent, 1);
    assert.equal(short.response_times.inbound_bursts, 1);
    assert.equal(short.response_times.answered_bursts, 0);
    assert.equal(short.response_times.median_minutes, null);
    assert.ok(short.insights.some((line) => line.includes('had no reply')));

    const other = getAnalytics({ days: 30, now: NOW, accountId: 'nonexistent-account' });
    assert.equal(other.messages.total, 0);
    assert.equal(other.chats.total, 0);
    assert.equal(other.busiest_chats.length, 0);
    assert.equal(other.response_times.inbound_bursts, 0);
  });

  it('reports outbox, drafts, reminders and health history', () => {
    const later = NOW + 1000;
    enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID_A,
      body: 'Queued analytics message',
      reason: 'scheduled',
      scheduledFor: later + 60_000,
      now: NOW,
    });
    createOutboundDraft({
      accountId: 'default',
      recipient: JID_A,
      recipientJid: JID_A,
      kind: 'text',
      body: 'Pending draft',
      now: NOW,
    });
    createReminder({
      accountId: 'default',
      message: 'Due reminder for analytics',
      dueAt: later,
      now: NOW,
    });
    recordHealthSnapshot(later);

    const analytics = getAnalytics({ days: 30, now: later });
    assert.equal(analytics.outbox.pending, 1);
    assert.equal(analytics.drafts.pending, 1);
    assert.equal(analytics.reminders.due, 1);
    assert.equal(analytics.health.history.length, 1);
    assert.equal(analytics.health.latest?.outbox_pending, 1);
    assert.equal(analytics.health.latest?.reminders_due, 1);
    assert.equal(analytics.health.latest?.drafts_pending, 1);
    assert.equal(analytics.health.latest?.accounts_total, 1);
    assert.ok(analytics.insights.some((line) => line.includes('health snapshot')));

    assert.equal(maybeRecordHealthSnapshot(later + 2000), false);
    assert.equal(maybeRecordHealthSnapshot(later + 6 * 60_000), true);
  });
});

describe('tasks and analytics over MCP and HTTP', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tasks-mcp-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    ensureDirectories();
    getDatabase();

    const now = Date.now();
    saveMessage(message('mcp-ana-1', JID_D, false, now - 10 * 60_000, 'Are we on?', false));
    saveMessage(message('mcp-ana-2', JID_D, true, now - 5 * 60_000, 'Yes, see you soon'));

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'tasks-analytics-test', version: '1.0.0' });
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

  it('creates, lists, updates, completes and deletes tasks over MCP and shows them in get_inbox', async () => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 70);

    const created = await client.callTool({
      name: 'create_task',
      arguments: {
        chat: JID_D,
        title: 'Send the proposal',
        notes: 'Attach pricing',
        in_minutes: 60,
        assigned_to: 'Leon',
      },
    });
    assert.notEqual(created.isError, true);
    const createdPayload = JSON.parse(textOf(created)) as {
      status: string;
      task: { task_id: string; status: string; due_at: string; assigned_to: string; chat_jid: string };
    };
    assert.equal(createdPayload.status, 'created');
    assert.equal(createdPayload.task.status, 'open');
    assert.equal(createdPayload.task.assigned_to, 'Leon');
    assert.equal(createdPayload.task.chat_jid, JID_D);
    assert.ok(createdPayload.task.due_at);
    const taskId = createdPayload.task.task_id;

    const overdue = await client.callTool({
      name: 'create_task',
      arguments: {
        chat: JID_D,
        title: 'Overdue task',
        due_at: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
    });
    const overdueId = (JSON.parse(textOf(overdue)) as { task: { task_id: string } }).task.task_id;

    const listed = await client.callTool({
      name: 'list_tasks',
      arguments: { status: 'active' },
    });
    const listPayload = JSON.parse(textOf(listed)) as {
      count: number;
      counts: { open_total: number; overdue: number; open: number };
      tasks: Array<{ task_id: string; overdue: boolean }>;
    };
    assert.equal(listPayload.count, 2);
    assert.equal(listPayload.counts.open_total, 2);
    assert.equal(listPayload.counts.overdue, 1);
    const overdueRow = listPayload.tasks.find((task) => task.task_id === overdueId);
    assert.equal(overdueRow?.overdue, true);

    const updated = await client.callTool({
      name: 'update_task',
      arguments: { task_id: taskId, notes: 'Updated notes', assigned_to: 'Agent B' },
    });
    assert.notEqual(updated.isError, true);
    assert.equal(JSON.parse(textOf(updated)).task.assigned_to, 'Agent B');

    const inbox = await client.callTool({ name: 'get_inbox', arguments: {} });
    const inboxPayload = JSON.parse(textOf(inbox)) as {
      open_tasks_count: number;
      overdue_tasks_count: number;
      open_tasks: Array<{ task_id: string; overdue: boolean }>;
    };
    assert.equal(inboxPayload.open_tasks_count, 2);
    assert.equal(inboxPayload.overdue_tasks_count, 1);
    assert.ok(inboxPayload.open_tasks.some((task) => task.task_id === overdueId && task.overdue));

    const completed = await client.callTool({
      name: 'complete_task',
      arguments: { task_id: overdueId },
    });
    assert.notEqual(completed.isError, true);
    assert.equal(JSON.parse(textOf(completed)).status, 'done');

    const doneList = await client.callTool({
      name: 'list_tasks',
      arguments: { status: 'completed' },
    });
    assert.ok(
      (JSON.parse(textOf(doneList)) as { tasks: Array<{ task_id: string }> }).tasks.some(
        (task) => task.task_id === overdueId
      )
    );

    const deleted = await client.callTool({
      name: 'delete_task',
      arguments: { task_id: taskId },
    });
    assert.notEqual(deleted.isError, true);
    assert.equal(JSON.parse(textOf(deleted)).status, 'deleted');
    const bad = await client.callTool({
      name: 'create_task',
      arguments: { chat: 'No Such Contact', title: 'x' },
    });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /Could not resolve/);
  });

  it('returns analytics over MCP and the HTTP routes', async () => {
    const analyticsResult = await client.callTool({
      name: 'get_analytics',
      arguments: { days: 30 },
    });
    assert.notEqual(analyticsResult.isError, true);
    const analytics = JSON.parse(textOf(analyticsResult)) as {
      messages: { received: number; sent: number; total: number };
      response_times: { answered_bursts: number; median_minutes: number };
      health: { history: unknown[] };
    };
    assert.equal(analytics.messages.received, 1);
    assert.equal(analytics.messages.sent, 1);
    assert.equal(analytics.messages.total, 2);
    assert.equal(analytics.response_times.answered_bursts, 1);
    assert.equal(analytics.response_times.median_minutes, 5);

    const apiAnalytics = await fetch(`${base}/api/analytics?days=30`);
    assert.equal(apiAnalytics.status, 200);
    const apiAnalyticsBody = (await apiAnalytics.json()) as {
      messages: { total: number };
      account_id: string;
    };
    assert.equal(apiAnalyticsBody.messages.total, 2);
    assert.equal(apiAnalyticsBody.account_id, 'all');

    const created = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat: JID_D, title: 'HTTP task', due_at: new Date(Date.now() + 3600_000).toISOString() }),
    });
    assert.equal(created.status, 201);
    const createdTask = ((await created.json()) as { task: { task_id: string } }).task;

    const listed = await fetch(`${base}/api/tasks?status=active`);
    assert.equal(listed.status, 200);
    const listedBody = (await listed.json()) as { tasks: Array<{ task_id: string }> };
    assert.ok(listedBody.tasks.some((task) => task.task_id === createdTask.task_id));

    const patched = await fetch(`${base}/api/tasks/${createdTask.task_id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notes: 'Patched via API' }),
    });
    assert.equal(patched.status, 200);
    assert.equal(((await patched.json()) as { task: { notes: string } }).task.notes, 'Patched via API');

    const completed = await fetch(`${base}/api/tasks/${createdTask.task_id}/complete`, {
      method: 'POST',
    });
    assert.equal(completed.status, 200);
    assert.equal(((await completed.json()) as { status: string }).status, 'done');

    const deleted = await fetch(`${base}/api/tasks/${createdTask.task_id}`, {
      method: 'DELETE',
    });
    assert.equal(deleted.status, 200);
    const missing = await fetch(`${base}/api/tasks/task_missing/complete`, { method: 'POST' });
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();

    const health = await fetch(`${base}/health`);
    const healthBody = (await health.json()) as {
      tasks: { open: number; overdue: number };
      outbox: { pending: number };
    };
    assert.equal(typeof healthBody.tasks.open, 'number');
    assert.equal(typeof healthBody.tasks.overdue, 'number');
    assert.equal(typeof healthBody.outbox.pending, 'number');
  });
});
