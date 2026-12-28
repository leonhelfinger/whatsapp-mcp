import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import {
  eventMatchesFilter,
  emitAppEvent,
  initEventBridge,
  normalizeEventFilters,
  onAppEvent,
  type AppEvent,
} from '../src/events.js';
import {
  approveOutboundDraft,
  createOutboundDraft,
  markOutboundDraftSent,
  updateOutboundDraft,
} from '../src/outbound-drafts.js';
import { enqueueOutbox } from '../src/outbound-outbox.js';
import { processOutboxOnce } from '../src/outbox-worker.js';
import { emitLiveMessageEvent } from '../src/profiles/service.js';
import { createReminder, refreshReminders } from '../src/reminders.js';
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  enqueueWebhookDeliveries,
  getWebhookDelivery,
  getWebhookEndpoint,
  initWebhooks,
  listWebhookDeliveries,
  listWebhookEndpoints,
  processDueWebhookDeliveries,
  recoverStuckWebhookDeliveries,
  retryWebhookDelivery,
  signWebhookPayload,
  summarizeWebhookEndpoint,
  updateWebhookEndpoint,
  webhookBackoffMs,
  webhookSignatureHeader,
} from '../src/webhooks.js';

const JID = '15550003333@s.whatsapp.net';
const ENV_KEYS = [
  'STORAGE_DIR',
  'WEBHOOKS_ENABLED',
  'WEBHOOK_MAX_ATTEMPTS',
  'WEBHOOK_RETRY_BASE_MS',
  'WEBHOOK_POLL_INTERVAL_MS',
  'WEBHOOK_TIMEOUT_MS',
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

function clearWebhookEnv(): void {
  delete process.env.WEBHOOKS_ENABLED;
  delete process.env.WEBHOOK_MAX_ATTEMPTS;
  delete process.env.WEBHOOK_RETRY_BASE_MS;
  delete process.env.WEBHOOK_POLL_INTERVAL_MS;
  delete process.env.WEBHOOK_TIMEOUT_MS;
}

describe('event bus bridge and emissions', () => {
  let tmpDir: string;

  before(() => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-events-'));
    process.env.STORAGE_DIR = tmpDir;
    clearWebhookEnv();
    closeDatabase();
    ensureDirectories();
    getDatabase();
    initEventBridge();
  });

  beforeEach(() => {
    clearWebhookEnv();
    getDatabase().exec(
      'DELETE FROM webhook_endpoints; DELETE FROM webhook_deliveries; DELETE FROM outbound_outbox; DELETE FROM outbound_drafts; DELETE FROM draft_edits; DELETE FROM reminders; DELETE FROM messages; DELETE FROM outbound_audit;'
    );
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('matches event filters with exact names, prefix wildcards and *', () => {
    assert.equal(eventMatchesFilter('message.received', ['message.received']), true);
    assert.equal(eventMatchesFilter('message.received', ['message.*']), true);
    assert.equal(eventMatchesFilter('message.received', ['draft.*']), false);
    assert.equal(eventMatchesFilter('message.received', ['*']), true);
    assert.deepEqual(normalizeEventFilters(['message.*', 'draft.sent', 'bogus']), [
      'message.*',
      'draft.sent',
    ]);
    assert.deepEqual(normalizeEventFilters(undefined), ['*']);
    assert.deepEqual(normalizeEventFilters(['bogus'], ['fallback']), ['fallback']);
  });

  it('bridges live message events into message.received and message.sent', () => {
    const seen: AppEvent[] = [];
    const off = onAppEvent((event) => seen.push(event));
    try {
      emitLiveMessageEvent({
        id: 'evt-msg-1',
        account_id: 'default',
        chat_jid: JID,
        sender_jid: JID,
        sender_name: 'Maya',
        phone_number: '15550003333',
        text: 'Hello from Maya',
        timestamp: 1_800_000_000_000,
        from_me: 0,
        is_read: 0,
        raw_json: null,
      });
      emitLiveMessageEvent({
        id: 'evt-msg-2',
        account_id: 'default',
        chat_jid: JID,
        sender_jid: 'me@s.whatsapp.net',
        sender_name: 'Me',
        phone_number: null,
        text: 'Hello back',
        timestamp: 1_800_000_001_000,
        from_me: 1,
        is_read: 1,
        raw_json: null,
      });
    } finally {
      off();
    }
    assert.equal(seen.length, 2);
    assert.equal(seen[0].type, 'message.received');
    assert.equal(seen[0].account_id, 'default');
    assert.equal(seen[0].chat_jid, JID);
    assert.equal(seen[0].data.text, 'Hello from Maya');
    assert.equal(seen[0].data.message_id, 'evt-msg-1');
    assert.equal(seen[1].type, 'message.sent');
    assert.equal(seen[1].data.text, 'Hello back');
    assert.match(seen[0].id, /^evt_[a-f0-9]+$/);
  });

  it('emits draft lifecycle, outbox and reminder events', async () => {
    const seen: AppEvent[] = [];
    const off = onAppEvent((event) => seen.push(event));
    try {
      const draft = createOutboundDraft({
        accountId: 'default',
        recipient: JID,
        recipientJid: JID,
        kind: 'text',
        body: 'Draft body',
      });
      updateOutboundDraft(draft.id, { body: 'Edited draft' });
      approveOutboundDraft(draft.id, 'crm-session');
      markOutboundDraftSent(draft.id, { accountId: 'default', messageId: 'sent-evt-1' });
      assert.deepEqual(
        seen.map((event) => event.type),
        ['draft.created', 'draft.updated', 'draft.approved', 'draft.sent']
      );
      assert.equal(seen[0].account_id, 'default');
      assert.equal(seen[0].data.draft_id, draft.id);
      seen.length = 0;

      const now = Date.now();
      enqueueOutbox({
        accountId: 'default',
        kind: 'text',
        recipient: JID,
        body: 'Outbox event',
        createdBy: 'assistant',
        now,
      });
      assert.equal(seen[0].type, 'outbox.queued');
      const sent: string[] = [];
      const outboxResult = await processOutboxOnce({
        now,
        sendText: async (recipient, text, accountId) => {
          sent.push(text);
          return {
            success: true,
            accountId: accountId || 'default',
            messageId: 'outbox-evt-msg',
            recipient,
            timestamp: now,
          };
        },
      });
      assert.equal(outboxResult.sent, 1);
      assert.equal(sent[0], 'Outbox event');
      const outboxSent = seen.find((event) => event.type === 'outbox.sent');
      assert.ok(outboxSent);
      assert.equal(outboxSent?.data.message_id, 'outbox-evt-msg');
      assert.equal(outboxSent?.data.reason, 'manual');
      seen.length = 0;

      const noReply = createReminder({
        accountId: 'default',
        chatJid: JID,
        message: 'Nudge Maya',
        dueAt: now + 60_000,
        condition: 'no_reply',
        now,
      });
      saveMessage({
        id: 'reply-evt-1',
        account_id: 'default',
        chat_jid: JID,
        sender_jid: JID,
        sender_name: 'Maya',
        phone_number: '15550003333',
        text: 'Replied!',
        timestamp: now + 1000,
        from_me: 0,
        is_read: 0,
        raw_json: null,
      });
      refreshReminders(now + 2000);
      assert.equal(seen.some((event) => event.type === 'reminder.satisfied'), true);
      assert.equal(getDatabase().prepare('SELECT status FROM reminders WHERE id = ?').get(noReply.id)?.status, 'satisfied');
      seen.length = 0;

      const timeReminder = createReminder({
        accountId: 'default',
        message: 'Time reminder',
        dueAt: now + 3000,
        now,
      });
      refreshReminders(now + 3000);
      const dueEvent = seen.find((event) => event.type === 'reminder.due');
      assert.ok(dueEvent);
      assert.equal(dueEvent?.data.reminder_id, timeReminder.id);
    } finally {
      off();
    }
  });
});

describe('webhook endpoints, signing and dispatch', () => {
  let tmpDir: string;
  let receiver: Server;
  let receiverUrl: string;
  let requests: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  let responseStatus = 200;

  before(async () => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-webhooks-'));
    process.env.STORAGE_DIR = tmpDir;
    clearWebhookEnv();
    closeDatabase();
    ensureDirectories();
    getDatabase();
    initWebhooks();

    receiver = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push({ headers: req.headers, body });
        res.statusCode = responseStatus;
        res.end('ok');
      });
    });
    receiver.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => receiver.once('listening', () => resolve()));
    const address = receiver.address() as AddressInfo;
    receiverUrl = `http://127.0.0.1:${address.port}/hook`;
  });

  beforeEach(() => {
    clearWebhookEnv();
    requests = [];
    responseStatus = 200;
    getDatabase().exec(
      'DELETE FROM webhook_endpoints; DELETE FROM webhook_deliveries; DELETE FROM outbound_outbox; DELETE FROM outbound_drafts; DELETE FROM draft_edits; DELETE FROM reminders; DELETE FROM messages; DELETE FROM outbound_audit;'
    );
  });

  after(async () => {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('creates, lists, updates and deletes endpoints with validation', () => {
    assert.throws(() => createWebhookEndpoint({ url: 'ftp://example.test/hook' }), /http or https/);
    assert.throws(() => createWebhookEndpoint({ url: 'not a url' }), /Invalid webhook url/);
    assert.throws(
      () => createWebhookEndpoint({ url: receiverUrl, events: ['bogus.event'] }),
      /Unknown event/
    );
    assert.throws(
      () => createWebhookEndpoint({ url: receiverUrl, secret: 'short' }),
      /at least 16/
    );

    const endpoint = createWebhookEndpoint({
      url: receiverUrl,
      events: ['message.received', 'draft.*'],
      description: 'Test receiver',
      createdBy: 'admin-key',
    });
    assert.match(endpoint.id, /^wh_[a-f0-9]+$/);
    assert.match(endpoint.secret, /^whsec_[a-f0-9]+$/);
    assert.deepEqual(endpoint.events, ['message.received', 'draft.*']);
    assert.equal(endpoint.enabled, true);
    assert.equal(endpoint.created_by, 'admin-key');

    const publicSummary = summarizeWebhookEndpoint(endpoint);
    assert.equal('secret' in publicSummary, false);
    assert.equal(publicSummary.has_secret, true);
    assert.equal(summarizeWebhookEndpoint(endpoint, true).secret, endpoint.secret);

    assert.equal(listWebhookEndpoints().length, 1);
    const updated = updateWebhookEndpoint(endpoint.id, { enabled: false, events: ['message.*'] });
    assert.equal(updated.enabled, false);
    assert.deepEqual(updated.events, ['message.*']);
    assert.throws(() => updateWebhookEndpoint('wh_missing', { enabled: true }), /not found/);

    const secretRotated = updateWebhookEndpoint(endpoint.id, {
      secret: 'a-brand-new-signing-secret-123',
    });
    assert.equal(secretRotated.secret, 'a-brand-new-signing-secret-123');

    assert.equal(deleteWebhookEndpoint(endpoint.id), true);
    assert.equal(getWebhookEndpoint(endpoint.id), null);
    assert.equal(deleteWebhookEndpoint(endpoint.id), false);
  });

  it('delivers matching events as signed JSON with the expected headers', async () => {
    const endpoint = createWebhookEndpoint({
      url: receiverUrl,
      events: ['message.received'],
      description: 'message receiver',
    });
    const event = emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: JID,
      data: { message_id: 'm-1', text: 'Signed hello' },
    });

    const deliveries = listWebhookDeliveries({ endpointId: endpoint.id });
    assert.equal(deliveries.length, 1);
    const pending = deliveries[0];
    assert.equal(pending.status, 'pending');
    assert.equal(pending.event_type, 'message.received');
    assert.equal(pending.event_id, event.id);

    const now = Date.now();
    const result = await processDueWebhookDeliveries({ now });
    assert.equal(result.processed, 1);
    assert.equal(result.delivered, 1);
    assert.equal(requests.length, 1);

    const request = requests[0];
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers['x-webhook-event'], 'message.received');
    assert.equal(request.headers['x-webhook-id'], pending.id);
    assert.equal(request.headers['x-webhook-attempt'], '1');
    assert.equal(request.headers['user-agent'], 'whatsapp-mcp-webhooks/1.0');
    const timestamp = String(request.headers['x-webhook-timestamp']);
    assert.match(timestamp, /^\d+$/);
    assert.equal(
      request.headers['x-webhook-signature'],
      webhookSignatureHeader(endpoint.secret, timestamp, request.body)
    );
    assert.equal(
      request.headers['x-webhook-signature'],
      `sha256=${signWebhookPayload(endpoint.secret, timestamp, request.body)}`
    );
    assert.deepEqual(JSON.parse(request.body), event);
    assert.equal(JSON.parse(request.body).type, 'message.received');

    const delivered = getWebhookDelivery(pending.id)!;
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.attempts, 1);
    assert.equal(delivered.response_status, 200);
    assert.ok(delivered.delivered_at !== null);
    assert.equal(getWebhookEndpoint(endpoint.id)?.last_success_at, now);

    // A non-matching event queues nothing for this endpoint.
    emitAppEvent('outbox.sent', { account_id: 'default', data: { outbox_id: 'outbox_x' } });
    assert.equal(listWebhookDeliveries({ endpointId: endpoint.id }).length, 1);
    assert.equal(listWebhookDeliveries({ status: 'pending' }).length, 0);
  });

  it('retries failed deliveries with backoff and stops at the attempt limit', async () => {
    process.env.WEBHOOK_MAX_ATTEMPTS = '3';
    process.env.WEBHOOK_RETRY_BASE_MS = '1000';
    const endpoint = createWebhookEndpoint({ url: receiverUrl, events: ['message.received'] });

    responseStatus = 500;
    emitAppEvent('message.received', { account_id: 'default', chat_jid: JID, data: { text: 'Retry me' } });
    const now = Date.now();
    const first = await processDueWebhookDeliveries({ now });
    assert.equal(first.retried, 1);
    assert.equal(first.delivered, 0);
    let delivery = listWebhookDeliveries({ endpointId: endpoint.id })[0];
    assert.equal(delivery.id, listWebhookDeliveries({ endpointId: endpoint.id })[0].id);
    assert.equal(delivery.status, 'pending');
    assert.equal(delivery.attempts, 1);
    assert.equal(delivery.response_status, 500);
    assert.equal(delivery.last_error, 'HTTP 500');
    assert.equal(delivery.next_attempt_at, now + webhookBackoffMs(1));
    assert.equal(requests.length, 1);

    responseStatus = 200;
    const second = await processDueWebhookDeliveries({ now: delivery.next_attempt_at });
    assert.equal(second.delivered, 1);
    delivery = getWebhookDelivery(delivery.id)!;
    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.attempts, 2);
    assert.equal(delivery.response_status, 200);
    assert.equal(requests.length, 2);
  });

  it('marks permanently failing deliveries failed and supports manual retry', async () => {
    process.env.WEBHOOK_MAX_ATTEMPTS = '1';
    process.env.WEBHOOK_RETRY_BASE_MS = '1000';
    responseStatus = 500;
    const endpoint = createWebhookEndpoint({ url: receiverUrl, events: ['draft.sent'] });
    emitAppEvent('draft.sent', { account_id: 'default', data: { draft_id: 'draft_x' } });
    const now = Date.now();
    const result = await processDueWebhookDeliveries({ now });
    assert.equal(result.failed, 1);
    let delivery = listWebhookDeliveries({ endpointId: endpoint.id })[0];
    assert.equal(delivery.status, 'failed');
    assert.equal(delivery.attempts, 1);
    assert.equal(delivery.response_status, 500);
    assert.ok(getWebhookEndpoint(endpoint.id)?.last_failure_at !== null);
    assert.equal(getWebhookEndpoint(endpoint.id)?.last_success_at, null);

    const retried = retryWebhookDelivery(delivery.id, now + 1000);
    assert.equal(retried.status, 'pending');
    assert.equal(retried.attempts, 0);
    assert.equal(retried.last_error, null);

    responseStatus = 200;
    const delivered = await processDueWebhookDeliveries({ now: now + 1000 });
    assert.equal(delivered.delivered, 1);
    assert.equal(getWebhookDelivery(delivery.id)?.status, 'delivered');
    assert.throws(() => retryWebhookDelivery(delivery.id), /already delivered/);
  });

  it('respects disabled endpoints, endpoint deletion and recovery of stuck deliveries', async () => {
    const endpoint = createWebhookEndpoint({ url: receiverUrl, events: ['message.received'] });
    updateWebhookEndpoint(endpoint.id, { enabled: false });
    emitAppEvent('message.received', { account_id: 'default', chat_jid: JID, data: { text: 'ignored' } });
    assert.equal(listWebhookDeliveries().length, 0);

    updateWebhookEndpoint(endpoint.id, { enabled: true });
    emitAppEvent('message.received', { account_id: 'default', chat_jid: JID, data: { text: 'queued' } });
    const queued = listWebhookDeliveries({ endpointId: endpoint.id })[0];
    assert.equal(queued.status, 'pending');
    assert.equal(deleteWebhookEndpoint(endpoint.id), true);
    assert.equal(getWebhookDelivery(queued.id)?.status, 'failed');
    assert.equal(getWebhookDelivery(queued.id)?.last_error, 'Endpoint deleted');

    process.env.WEBHOOKS_ENABLED = 'false';
    try {
      const endpointsBefore = listWebhookEndpoints().length;
      const event = emitAppEvent('message.received', { account_id: 'default', data: { text: 'off' } });
      assert.equal(enqueueWebhookDeliveries(event).length, 0);
      assert.equal(listWebhookEndpoints().length, endpointsBefore);
    } finally {
      delete process.env.WEBHOOKS_ENABLED;
    }

    const stuckEndpoint = createWebhookEndpoint({ url: receiverUrl, events: ['message.received'] });
    emitAppEvent('message.received', { account_id: 'default', data: { text: 'stuck' } });
    const stuck = listWebhookDeliveries({ endpointId: stuckEndpoint.id })[0];
    const now = Date.now();
    getDatabase()
      .prepare("UPDATE webhook_deliveries SET status = 'delivering', updated_at = ? WHERE id = ?")
      .run(now - 5 * 60_000, stuck.id);
    assert.ok(recoverStuckWebhookDeliveries(now) >= 1);
    assert.equal(getWebhookDelivery(stuck.id)?.status, 'pending');
  });
});
