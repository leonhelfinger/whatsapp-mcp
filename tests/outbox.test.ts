import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase } from '../src/db/index.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { listOutboundAudit } from '../src/outbound-controls.js';
import {
  approveOutboundDraft,
  createOutboundDraft,
  getOutboundDraft,
} from '../src/outbound-drafts.js';
import {
  cancelOutboxItem,
  countOutbox,
  dueOutboxItems,
  enqueueOutbox,
  getOutboxItem,
  isPermanentOutboxError,
  listOutbox,
  markOutboxSent,
  outboxBackoffMs,
  recoverStuckOutbox,
  retryOutboxItem,
} from '../src/outbound-outbox.js';
import { processOutboxOnce, runWorkerTick } from '../src/outbox-worker.js';
import { formatQuietHoursTime } from '../src/quiet-hours.js';
import { createServerApp } from '../src/server.js';
import type { SendWhatsAppMediaInput, SendWhatsAppMediaResult } from '../src/whatsapp/index.js';

const JID = '15550001111@s.whatsapp.net';
const QUIET_ENV = ['QUIET_HOURS_START', 'QUIET_HOURS_END', 'QUIET_HOURS_TZ'];
const OUTBOX_ENV = [
  'OUTBOX_ENABLED',
  'OUTBOX_POLL_INTERVAL_MS',
  'OUTBOX_RETRY_BASE_MS',
  'OUTBOX_MAX_ATTEMPTS',
];
const savedEnv: Record<string, string | undefined> = {};

function saveEnv(keys: string[]): void {
  for (const key of keys) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  }
}

function restoreEnv(keys: string[]): void {
  for (const key of keys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function clearQuietEnv(): void {
  delete process.env.QUIET_HOURS_START;
  delete process.env.QUIET_HOURS_END;
  delete process.env.QUIET_HOURS_TZ;
}

function setQuietAroundNow(): void {
  const now = new Date();
  const current = now.getUTCHours() * 60 + now.getUTCMinutes();
  process.env.QUIET_HOURS_START = formatQuietHoursTime((current + 1440 - 60) % 1440);
  process.env.QUIET_HOURS_END = formatQuietHoursTime((current + 120) % 1440);
  process.env.QUIET_HOURS_TZ = 'UTC';
}

function fakeTextFactory(
  sent: Array<{ recipient: string; text: string; accountId?: string; replyId?: string }>,
  now: number
) {
  return async (
    recipient: string,
    text: string,
    accountId?: string,
    replyId?: string
  ) => {
    sent.push({ recipient, text, accountId, replyId });
    return {
      success: true,
      accountId: accountId || 'default',
      messageId: `fake-outbox-${sent.length}`,
      recipient,
      timestamp: now,
    };
  };
}

describe('durable outbox store and worker', () => {
  let tmpDir: string;

  before(() => {
    saveEnv([...QUIET_ENV, ...OUTBOX_ENV, 'STORAGE_DIR']);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbox-'));
    process.env.STORAGE_DIR = tmpDir;
    clearQuietEnv();
    for (const key of OUTBOX_ENV) delete process.env[key];
    closeDatabase();
    ensureDirectories();
    getDatabase();
  });

  beforeEach(() => {
    clearQuietEnv();
    for (const key of OUTBOX_ENV) delete process.env[key];
    const db = getDatabase();
    db.exec(
      'DELETE FROM outbound_outbox; DELETE FROM outbound_audit; DELETE FROM outbound_drafts; DELETE FROM draft_edits;'
    );
  });

  afterEach(() => {
    clearQuietEnv();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv([...QUIET_ENV, ...OUTBOX_ENV, 'STORAGE_DIR']);
  });

  it('validates items, stores them durably and exposes due items', () => {
    const now = 1_800_000_100_000;
    assert.throws(
      () => enqueueOutbox({ accountId: 'default', kind: 'text', recipient: JID, body: '  ', now }),
      /non-empty text/
    );
    assert.throws(
      () => enqueueOutbox({ accountId: 'default', kind: 'media', recipient: JID, mediaType: 'image', source: '', now }),
      /source/
    );
    assert.throws(
      () => enqueueOutbox({ accountId: 'default', kind: 'media', recipient: JID, mediaType: 'nope', source: 'x', now }),
      /media_type/
    );
    const item = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      body: 'Hello outbox',
      createdBy: 'assistant',
      now,
    });
    assert.match(item.id, /^outbox_[a-f0-9]+$/);
    assert.equal(item.status, 'pending');
    assert.equal(item.reason, 'manual');
    assert.equal(item.next_attempt_at, now);
    assert.equal(item.attempts, 0);
    assert.equal(item.recipient_jid, JID);
    assert.equal(item.created_by, 'assistant');
    assert.ok(dueOutboxItems(now).some((row) => row.id === item.id));
    assert.equal(dueOutboxItems(now - 1).some((row) => row.id === item.id), false);
    assert.equal(countOutbox('pending'), 1);
    assert.equal(listOutbox({ status: 'pending' }).length, 1);
  });

  it('delivers a due text item, audits it and marks it sent', async () => {
    const now = 1_800_000_200_000;
    const item = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      body: 'Deliver me',
      createdBy: 'assistant',
      now,
    });
    const sent: Array<{ recipient: string; text: string }> = [];
    const result = await processOutboxOnce({
      now,
      sendText: fakeTextFactory(sent, now),
    });
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].recipient, JID);
    assert.equal(sent[0].text, 'Deliver me');
    const stored = getOutboxItem(item.id)!;
    assert.equal(stored.status, 'sent');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.sent_message_id, 'fake-outbox-1');
    assert.equal(stored.sent_account_id, 'default');
    const audit = listOutboundAudit(10, 'default').find((row) => row.detail?.includes(item.id));
    assert.ok(audit);
    assert.equal(audit?.status, 'sent');
    assert.equal(audit?.tool, 'outbox_delivery');
    assert.equal(audit?.auth_label, 'assistant');

    // A second pass does not send it again.
    const repeat = await processOutboxOnce({ now: now + 60_000, sendText: fakeTextFactory(sent, now) });
    assert.equal(repeat.sent, 0);
    assert.equal(sent.length, 1);
  });

  it('shifts scheduling into quiet hours and defers a due item at send time', async () => {
    process.env.QUIET_HOURS_START = '22:00';
    process.env.QUIET_HOURS_END = '07:00';
    process.env.QUIET_HOURS_TZ = 'UTC';
    const nextMorning = Date.UTC(2026, 0, 16, 7, 0);
    const duringQuiet = Date.UTC(2026, 0, 15, 22, 30);

    // Enqueued while quiet: shifted immediately to the next allowed time.
    const shifted = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      body: 'Quiet enqueue',
      now: duringQuiet,
    });
    assert.equal(shifted.next_attempt_at, nextMorning);
    assert.equal(shifted.scheduled_for, nextMorning);
    assert.equal(shifted.reason, 'manual');

    // Enqueued before quiet hours, then due while quiet: deferred, not sent.
    const beforeQuiet = duringQuiet - 40 * 60_000;
    const dueInQuiet = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      body: 'Deferred at send time',
      now: beforeQuiet,
    });
    assert.equal(dueInQuiet.next_attempt_at, beforeQuiet);
    const sent: Array<{ recipient: string; text: string }> = [];
    const result = await processOutboxOnce({
      now: duringQuiet,
      sendText: fakeTextFactory(sent, duringQuiet),
    });
    assert.equal(result.deferred, 1);
    assert.equal(result.sent, 0);
    assert.equal(sent.length, 0);
    const deferred = getOutboxItem(dueInQuiet.id)!;
    assert.equal(deferred.status, 'pending');
    assert.equal(deferred.next_attempt_at, nextMorning);
    assert.equal(deferred.attempts, 0);

    // At the allowed time it is delivered.
    const delivered = await processOutboxOnce({
      now: nextMorning,
      sendText: fakeTextFactory(sent, nextMorning),
    });
    assert.equal(delivered.sent, 2);
    assert.equal(sent.length, 2);
  });

  it('retries transient failures with exponential backoff until success or max attempts', async () => {
    const now = 1_800_000_300_000;
    const item = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      body: 'Retry me',
      maxAttempts: 3,
      createdBy: 'assistant',
      now,
    });
    let failure = 'Connection Closed';
    const failOnce = async () => {
      throw new Error(failure);
    };
    const first = await processOutboxOnce({ now, sendText: failOnce });
    assert.equal(first.retried, 1);
    assert.equal(first.failed, 0);
    let current = getOutboxItem(item.id)!;
    assert.equal(current.status, 'pending');
    assert.equal(current.attempts, 1);
    assert.equal(current.next_attempt_at, now + outboxBackoffMs(1));
    assert.match(current.last_error || '', /Connection Closed/);

    const second = await processOutboxOnce({ now: current.next_attempt_at, sendText: failOnce });
    assert.equal(second.retried, 1);
    current = getOutboxItem(item.id)!;
    assert.equal(current.attempts, 2);
    assert.equal(current.next_attempt_at, now + outboxBackoffMs(1) + outboxBackoffMs(2));

    const third = await processOutboxOnce({ now: current.next_attempt_at, sendText: failOnce });
    assert.equal(third.failed, 1);
    current = getOutboxItem(item.id)!;
    assert.equal(current.status, 'failed');
    assert.equal(current.attempts, 3);
    assert.match(current.last_error || '', /Connection Closed/);
    const finalAudit = listOutboundAudit(10, 'default').find((row) => row.detail?.includes(item.id));
    assert.equal(finalAudit?.status, 'failed');
    assert.equal(finalAudit?.auth_label, 'assistant');
  });

  it('does not retry permanent failures such as opt-outs', async () => {
    const now = 1_800_000_400_000;
    const item = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      body: 'Do not retry',
      now,
    });
    const result = await processOutboxOnce({
      now,
      sendText: async () => {
        throw new Error(`Recipient ${JID} is opted out of outbound messages.`);
      },
    });
    assert.equal(result.failed, 1);
    assert.equal(result.retried, 0);
    const stored = getOutboxItem(item.id)!;
    assert.equal(stored.status, 'failed');
    assert.equal(stored.attempts, 1);
    const audit = listOutboundAudit(10, 'default').find((row) => row.detail?.includes(item.id));
    assert.equal(audit?.status, 'blocked');
    assert.equal(isPermanentOutboxError(`Recipient ${JID} is opted out of outbound messages.`), true);
    assert.equal(isPermanentOutboxError('WhatsApp account "default" is not connected.'), false);
  });

  it('cancels, retries and recovers stuck outbox items', async () => {
    const now = 1_800_000_500_000;
    const pending = enqueueOutbox({ accountId: 'default', kind: 'text', recipient: JID, body: 'Cancel me', now });
    assert.equal(cancelOutboxItem(pending.id, now).status, 'cancelled');
    assert.equal(cancelOutboxItem(pending.id, now).status, 'cancelled');

    const failed = enqueueOutbox({ accountId: 'default', kind: 'text', recipient: JID, body: 'Retry manually', now });
    await processOutboxOnce({
      now,
      sendText: async () => {
        throw new Error('socket closed');
      },
    });
    const beforeRetry = getOutboxItem(failed.id)!;
    assert.equal(beforeRetry.status, 'pending');
    // Force a terminal failure then retry it manually.
    getDatabase()
      .prepare("UPDATE outbound_outbox SET status = 'failed', attempts = 8 WHERE id = ?")
      .run(failed.id);
    const retried = retryOutboxItem(failed.id, now + 1_000);
    assert.equal(retried.status, 'pending');
    assert.equal(retried.attempts, 0);
    assert.equal(retried.last_error, null);
    assert.equal(retried.next_attempt_at, now + 1_000);

    const sentItem = enqueueOutbox({ accountId: 'default', kind: 'text', recipient: JID, body: 'Already sent', now });
    markOutboxSent(sentItem.id, { accountId: 'default', messageId: 'm-sent', now });
    assert.throws(() => cancelOutboxItem(sentItem.id, now), /already sent/);
    assert.throws(() => retryOutboxItem(sentItem.id, now), /already sent/);

    const stuck = enqueueOutbox({ accountId: 'default', kind: 'text', recipient: JID, body: 'Stuck', now });
    getDatabase()
      .prepare("UPDATE outbound_outbox SET status = 'sending', updated_at = ? WHERE id = ?")
      .run(now - 5 * 60_000, stuck.id);
    assert.ok(recoverStuckOutbox(now) >= 1);
    assert.equal(getOutboxItem(stuck.id)?.status, 'pending');
  });

  it('delivers media items and updates linked drafts', async () => {
    const now = 1_800_000_600_000;
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Queued draft text',
      now,
    });
    approveOutboundDraft(draft.id, 'crm-session', now);
    const linked = enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: JID,
      recipientJid: JID,
      body: 'Queued draft text',
      draftId: draft.id,
      reason: 'quiet_hours',
      createdBy: 'crm-session',
      now,
    });
    const sent: Array<{ recipient: string; text: string }> = [];
    const first = await processOutboxOnce({ now, sendText: fakeTextFactory(sent, now) });
    assert.equal(first.sent, 1);
    const sentDraft = getOutboundDraft(draft.id)!;
    assert.equal(sentDraft.status, 'sent');
    assert.equal(sentDraft.sent_message_id, 'fake-outbox-1');

    const media = enqueueOutbox({
      accountId: 'default',
      kind: 'media',
      recipient: JID,
      recipientJid: JID,
      body: 'A caption',
      mediaType: 'image',
      source: 'https://example.test/photo.jpg',
      fileName: 'photo.jpg',
      mimetype: 'image/jpeg',
      now: linked.next_attempt_at + 1_000,
    });
    const mediaSent: SendWhatsAppMediaInput[] = [];
    const second = await processOutboxOnce({
      now: media.next_attempt_at,
      sendText: fakeTextFactory(sent, now),
      sendMedia: async (input): Promise<SendWhatsAppMediaResult> => {
        mediaSent.push(input);
        return {
          success: true,
          accountId: 'default',
          messageId: 'fake-media-1',
          recipient: JID,
          mediaType: 'image',
          mimetype: 'image/jpeg',
          fileSize: 10,
          fileName: 'photo.jpg',
          timestamp: now,
        };
      },
    });
    assert.equal(second.sent, 1);
    assert.equal(mediaSent.length, 1);
    assert.equal(mediaSent[0].caption, 'A caption');
    assert.equal(mediaSent[0].mediaType, 'image');
    assert.equal(getOutboxItem(media.id)?.sent_message_id, 'fake-media-1');
  });

  it('runs a combined worker tick for reminders and outbox', async () => {
    const now = 1_800_000_700_000;
    enqueueOutbox({ accountId: 'default', kind: 'text', recipient: JID, body: 'Tick', now });
    const sent: Array<{ recipient: string; text: string }> = [];
    const result = await runWorkerTick({ now, sendText: fakeTextFactory(sent, now) });
    assert.equal(result.outbox.sent, 1);
    assert.equal(result.remindersDue, 0);
    assert.equal(result.remindersSatisfied, 0);
    assert.equal(sent.length, 1);
  });
});

describe('scheduling, quiet hours and queue over MCP/HTTP', () => {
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
    saveEnv([
      ...QUIET_ENV,
      'STORAGE_DIR',
      'API_KEY',
      'API_KEYS',
      'CRM_PASSWORD',
      'RATE_LIMIT_RPM',
      'OUTBOX_ENABLED',
    ]);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbox-mcp-'));
    process.env.STORAGE_DIR = tmpDir;
    clearQuietEnv();
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    delete process.env.OUTBOX_ENABLED;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    ensureDirectories();
    getDatabase();

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'outbox-test', version: '1.0.0' });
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
    restoreEnv([
      ...QUIET_ENV,
      'STORAGE_DIR',
      'API_KEY',
      'API_KEYS',
      'CRM_PASSWORD',
      'RATE_LIMIT_RPM',
      'OUTBOX_ENABLED',
    ]);
  });

  afterEach(() => {
    clearQuietEnv();
  });

  it('schedules, lists and cancels a message, including validation', async () => {
    const scheduled = await client.callTool({
      name: 'schedule_message',
      arguments: { recipient_number: JID, text: 'Scheduled hello', in_minutes: 60 },
    });
    assert.notEqual(scheduled.isError, true);
    const payload = JSON.parse(textOf(scheduled)) as {
      status: string;
      outbox_id: string;
      quiet_hours_adjusted: boolean;
      outbox: { status: string; reason: string };
    };
    assert.equal(payload.status, 'scheduled');
    assert.equal(payload.outbox.status, 'pending');
    assert.equal(payload.outbox.reason, 'scheduled');
    assert.equal(payload.quiet_hours_adjusted, false);

    const listed = await client.callTool({ name: 'list_outbox', arguments: { status: 'pending' } });
    const listPayload = JSON.parse(textOf(listed)) as {
      counts: { pending: number };
      quiet_hours: { active: boolean };
      items: Array<{ outbox_id: string }>;
    };
    assert.ok(listPayload.items.some((item) => item.outbox_id === payload.outbox_id));
    assert.equal(listPayload.quiet_hours.active, false);

    const cancelled = await client.callTool({
      name: 'cancel_outbox_item',
      arguments: { outbox_id: payload.outbox_id },
    });
    assert.notEqual(cancelled.isError, true);
    assert.equal(getOutboxItem(payload.outbox_id)?.status, 'cancelled');

    const both = await client.callTool({
      name: 'schedule_message',
      arguments: { recipient_number: JID, text: 'x', in_minutes: 10, send_at: new Date(Date.now() + 300_000).toISOString() },
    });
    assert.equal(both.isError, true);
    assert.match(textOf(both), /only one of send_at or in_minutes/i);

    const past = await client.callTool({
      name: 'schedule_message',
      arguments: { recipient_number: JID, text: 'x', send_at: new Date(Date.now() - 60_000).toISOString() },
    });
    assert.equal(past.isError, true);
    assert.match(textOf(past), /at least 5 seconds/i);
  });

  it('queues direct sends during quiet hours instead of sending', async () => {
    setQuietAroundNow();
    try {
      const result = await client.callTool({
        name: 'send_whatsapp_message',
        arguments: { recipient_number: JID, text: 'Quiet hours message' },
      });
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(textOf(result)) as {
        status: string;
        sent: boolean;
        outbox_id: string;
        quiet_hours: { active: boolean };
      };
      assert.equal(payload.status, 'queued');
      assert.equal(payload.sent, false);
      assert.equal(payload.quiet_hours.active, true);
      const item = getOutboxItem(payload.outbox_id)!;
      assert.equal(item.reason, 'quiet_hours');
      assert.equal(item.status, 'pending');

      const media = await client.callTool({
        name: 'send_media',
        arguments: {
          recipient_number: JID,
          media_type: 'image',
          source: '/tmp/quiet-hours.jpg',
          caption: 'Queued media',
        },
      });
      assert.notEqual(media.isError, true);
      const mediaPayload = JSON.parse(textOf(media)) as { status: string; outbox_id: string };
      assert.equal(mediaPayload.status, 'queued');
      assert.equal(getOutboxItem(mediaPayload.outbox_id)?.kind, 'media');

      const reaction = await client.callTool({
        name: 'send_reaction',
        arguments: { message_id: 'nonexistent', emoji: '👍' },
      });
      const reactionPayload = JSON.parse(textOf(reaction)) as { status: string; sent: boolean };
      assert.equal(reactionPayload.status, 'quiet_hours');
      assert.equal(reactionPayload.sent, false);
    } finally {
      clearQuietEnv();
    }
  });

  it('catches transient direct-send failures in the retry outbox', async () => {
    const result = await client.callTool({
      name: 'send_whatsapp_message',
      arguments: { recipient_number: JID, text: 'Retry this after reconnect' },
    });
    assert.notEqual(result.isError, true);
    const payload = JSON.parse(textOf(result)) as {
      status: string;
      outbox_id: string;
      last_error: string;
      next_attempt_at: string;
    };
    assert.equal(payload.status, 'queued');
    assert.match(payload.last_error, /not connected/i);
    const item = getOutboxItem(payload.outbox_id)!;
    assert.equal(item.reason, 'retry');
    assert.equal(item.status, 'pending');
    assert.equal(item.attempts, 0);
    assert.ok(Date.parse(payload.next_attempt_at) > Date.now() - 1000);
  });

  it('exposes the queue and quiet-hours status over /api/outbox and /health', async () => {
    const scheduled = await client.callTool({
      name: 'schedule_message',
      arguments: { recipient_number: JID, text: 'Visible in API', in_minutes: 90 },
    });
    const outboxId = (JSON.parse(textOf(scheduled)) as { outbox_id: string }).outbox_id;

    const response = await fetch(`${base}/api/outbox?status=pending`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      counts: { pending: number };
      quiet_hours: { enabled: boolean; active: boolean };
      items: Array<{ outbox_id: string }>;
    };
    assert.ok(body.counts.pending >= 1);
    assert.equal(body.quiet_hours.enabled, false);
    assert.ok(body.items.some((item) => item.outbox_id === outboxId));

    const cancel = await fetch(`${base}/api/outbox/${outboxId}/cancel`, { method: 'POST' });
    assert.equal(cancel.status, 200);
    assert.equal(((await cancel.json()) as { status: string }).status, 'cancelled');

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as {
      outbox: { pending: number; sent: number };
      quiet_hours: { enabled: boolean };
    };
    assert.equal(typeof healthBody.outbox.pending, 'number');
    assert.equal(typeof healthBody.outbox.sent, 'number');
    assert.equal(healthBody.quiet_hours.enabled, false);
  });
});
