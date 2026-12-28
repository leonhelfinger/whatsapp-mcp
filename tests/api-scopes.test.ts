import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type express from 'express';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  expandScopes,
  getConfiguredApiKeys,
  hasScope,
  isApiAuthRequired,
  parseApiKeys,
} from '../src/api-keys.js';
import { isCrmAuthRequired, isCrmSetupRequired } from '../src/middleware/crm-credentials.js';
import { getOutboundDraft } from '../src/outbound-drafts.js';
import { resolveRequestAuth } from '../src/middleware/auth.js';
import { createServerApp } from '../src/server.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase } from '../src/db/index.js';

function mockRequest(
  opts: { headers?: Record<string, string>; query?: Record<string, string> } = {}
): express.Request {
  return {
    method: 'GET',
    headers: opts.headers || {},
    query: opts.query || {},
  } as unknown as express.Request;
}

const READ_TOKEN = 'reader-token-1234567890';
const DRAFT_TOKEN = 'drafter-token-1234567890';
const SEND_TOKEN = 'assistant-token-1234567890';
const ADMIN_TOKEN = 'boss-token-1234567890';
const API_KEYS_ENV = [
  `reader:read:${READ_TOKEN}`,
  `drafter:read,draft:${DRAFT_TOKEN}`,
  `assistant:read,draft,send:${SEND_TOKEN}`,
  `boss:read,draft,send,admin:${ADMIN_TOKEN}`,
].join(';');

describe('scoped API key configuration', () => {
  const ENV_KEYS = ['API_KEY', 'API_KEYS'];

  function withEnv(values: Record<string, string | undefined>, fn: () => void) {
    const saved: Record<string, string | undefined> = {};
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    try {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fn();
    } finally {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  }

  it('parses label:scopes:token entries and expands the scope hierarchy', () => {
    const keys = parseApiKeys(
      `reader:read:${READ_TOKEN};drafter:draft:${DRAFT_TOKEN};` +
        `assistant:read,draft,send:${SEND_TOKEN};boss:admin:${ADMIN_TOKEN}`
    );
    assert.equal(keys.length, 4);
    assert.deepEqual(keys.map((key) => key.label), ['reader', 'drafter', 'assistant', 'boss']);
    assert.deepEqual(keys[0].scopes, ['read']);
    assert.deepEqual(keys[1].scopes, ['read', 'draft']);
    assert.deepEqual(keys[2].scopes, ['read', 'draft', 'send']);
    assert.deepEqual(keys[3].scopes, ['read', 'draft', 'send', 'admin']);
    assert.equal(keys[0].source, 'env');
    assert.equal(hasScope(keys[0].scopes, 'send'), false);
    assert.equal(hasScope(keys[2].scopes, 'send'), true);
    assert.equal(hasScope(keys[2].scopes, 'admin'), false);
    assert.equal(hasScope(keys[3].scopes, 'admin'), true);
    assert.deepEqual(expandScopes(['send']), ['read', 'draft', 'send']);
  });

  it('skips malformed, duplicate, unknown-scope and short-token entries', () => {
    const keys = parseApiKeys(
      [
        'missing-scopes',
        'bad scope:read,superuser:token-1234567890',
        'short:read:abc',
        `ok:read:${READ_TOKEN}`,
        `ok:read:another-token-123456`,
        `dupe:read:${READ_TOKEN}`,
        '# comment',
        '',
      ].join(';')
    );
    assert.equal(keys.length, 1);
    assert.equal(keys[0].label, 'ok');
  });

  it('treats legacy API_KEY as an admin key and reports whether auth is required', () => {
    withEnv({ API_KEY: 'legacy-secret-key', API_KEYS: undefined }, () => {
      const keys = getConfiguredApiKeys();
      assert.equal(keys.length, 1);
      assert.equal(keys[0].label, 'api-key');
      assert.equal(keys[0].source, 'legacy');
      assert.equal(hasScope(keys[0].scopes, 'admin'), true);
      assert.equal(isApiAuthRequired(), true);
    });
    withEnv({ API_KEY: undefined, API_KEYS: undefined }, () => {
      assert.equal(isApiAuthRequired(), false);
      const open = resolveRequestAuth(mockRequest());
      assert.equal(open?.source, 'open');
      assert.equal(open?.label, 'anonymous');
      assert.equal(hasScope(open!.scopes, 'admin'), true);
    });
  });

  it('keeps browser auth required when only scoped API_KEYS are configured', () => {
    withEnv({ API_KEY: undefined, API_KEYS: `reader:read:${READ_TOKEN}` }, () => {
      assert.equal(isApiAuthRequired(), true);
      assert.equal(isCrmAuthRequired(), true);
      assert.equal(isCrmSetupRequired(), false);
    });
    withEnv({ API_KEY: undefined, API_KEYS: undefined }, () => {
      assert.equal(isApiAuthRequired(), false);
    });
  });

  it('resolves scoped identities from Bearer, X-API-Key and query tokens', () => {
    withEnv({ API_KEY: undefined, API_KEYS: API_KEYS_ENV }, () => {
      const reader = resolveRequestAuth(
        mockRequest({ headers: { authorization: `Bearer ${READ_TOKEN}` } })
      );
      assert.equal(reader?.label, 'reader');
      assert.deepEqual(reader?.scopes, ['read']);

      const drafter = resolveRequestAuth(
        mockRequest({ headers: { 'x-api-key': DRAFT_TOKEN } })
      );
      assert.equal(drafter?.label, 'drafter');
      assert.deepEqual(drafter?.scopes, ['read', 'draft']);

      const admin = resolveRequestAuth(
        mockRequest({ headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
      );
      assert.equal(admin?.label, 'boss');
      assert.equal(hasScope(admin!.scopes, 'admin'), true);

      assert.equal(resolveRequestAuth(mockRequest()), null);
      assert.equal(
        resolveRequestAuth(mockRequest({ headers: { authorization: 'Bearer wrong-token-123456' } })),
        null
      );
      const queryAuth = resolveRequestAuth(mockRequest({ query: { api_key: READ_TOKEN } }));
      assert.equal(queryAuth?.label, 'reader');
    });
  });
});

describe('scoped API keys and draft approvals over HTTP', () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  let cookie = '';
  const originalEnv: Record<string, string | undefined> = {};
  const clients: Client[] = [];
  const transports: StreamableHTTPClientTransport[] = [];
  let pendingDraftId = '';

  async function connectMcp(token: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'scope-test', version: '1.0.0' });
    await client.connect(transport);
    clients.push(client);
    transports.push(transport);
    return client;
  }

  function textOf(result: { content?: unknown }): string {
    const content = result.content as Array<{ type: string; text?: string }> | undefined;
    return content?.find((block) => block.type === 'text')?.text || '';
  }

  before(async () => {
    for (const key of [
      'STORAGE_DIR',
      'CRM_PASSWORD',
      'API_KEY',
      'API_KEYS',
      'OUTBOUND_CONFIRMATION',
      'OUTBOUND_DRAFT_TTL_MS',
      'RATE_LIMIT_RPM',
      'PUBLIC_URL',
      'CRM_SESSION_TTL_MS',
    ]) {
      originalEnv[key] = process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-api-scopes-'));
    process.env.STORAGE_DIR = tmpDir;
    process.env.RATE_LIMIT_RPM = '0';
    process.env.CRM_PASSWORD = 'crm-password-for-tests';
    process.env.API_KEYS = API_KEYS_ENV;
    delete process.env.API_KEY;
    delete process.env.OUTBOUND_CONFIRMATION;
    delete process.env.OUTBOUND_DRAFT_TTL_MS;
    closeDatabase();
    ensureDirectories();
    getDatabase();

    server = createServerApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.PUBLIC_URL = base;

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'crm-password-for-tests' }),
    });
    assert.equal(login.status, 200);
    cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    await login.arrayBuffer();
  });

  after(async () => {
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('denies read-only keys the draft and send scopes before touching WhatsApp', async () => {
    const reader = await connectMcp(READ_TOKEN);
    const { tools } = await reader.listTools();
    assert.equal(tools.length, 72);
    assert.equal(tools.some((tool) => tool.name === 'create_outbound_draft'), true);

    const readResult = await reader.callTool({ name: 'list_whatsapp_accounts', arguments: {} });
    assert.notEqual(readResult.isError, true);

    const draftResult = await reader.callTool({
      name: 'create_outbound_draft',
      arguments: { recipient_number: '15550001111@s.whatsapp.net', text: 'Hello from a read key' },
    });
    assert.equal(draftResult.isError, true);
    assert.match(textOf(draftResult), /requires the "draft" scope/);

    const sendResult = await reader.callTool({
      name: 'send_whatsapp_message',
      arguments: { recipient_number: '15550001111@s.whatsapp.net', text: 'Should not send' },
    });
    assert.equal(sendResult.isError, true);
    assert.match(textOf(sendResult), /requires the "send" scope/);

    const webhookResult = await reader.callTool({
      name: 'create_webhook',
      arguments: { url: 'https://example.test/hook' },
    });
    assert.equal(webhookResult.isError, true);
    assert.match(textOf(webhookResult), /requires the "admin" scope/);

    const automationResult = await reader.callTool({
      name: 'create_automation_rule',
      arguments: { name: 'Read key rule', actions: [{ type: 'pin_chat' }] },
    });
    assert.equal(automationResult.isError, true);
    assert.match(textOf(automationResult), /requires the "admin" scope/);
  });

  it('lets a draft key create drafts but not send them', async () => {
    const drafter = await connectMcp(DRAFT_TOKEN);
    const created = await drafter.callTool({
      name: 'create_outbound_draft',
      arguments: {
        recipient_number: '15550001111@s.whatsapp.net',
        text: 'Hi Maya, are we still on for tomorrow?',
      },
    });
    assert.notEqual(created.isError, true);
    const payload = JSON.parse(textOf(created)) as {
      status: string;
      sent: boolean;
      draft: { draft_id: string; status: string; text: string; created_by: string };
    };
    assert.equal(payload.status, 'draft_created');
    assert.equal(payload.sent, false);
    assert.equal(payload.draft.status, 'pending');
    assert.equal(payload.draft.created_by, 'drafter');
    pendingDraftId = payload.draft.draft_id;

    const deniedSend = await drafter.callTool({
      name: 'send_outbound_draft',
      arguments: { draft_id: pendingDraftId, confirm: true },
    });
    assert.equal(deniedSend.isError, true);
    assert.match(textOf(deniedSend), /requires the "send" scope/);

    const stored = getOutboundDraft(pendingDraftId);
    assert.equal(stored?.status, 'pending');
  });

  it('requires explicit confirmation from a send-scoped key and keeps the draft pending', async () => {
    const assistant = await connectMcp(SEND_TOKEN);
    const preview = await assistant.callTool({
      name: 'send_outbound_draft',
      arguments: { draft_id: pendingDraftId },
    });
    assert.notEqual(preview.isError, true);
    const payload = JSON.parse(textOf(preview)) as { status: string; sent: boolean; draft: { draft_id: string } };
    assert.equal(payload.status, 'confirmation_required');
    assert.equal(payload.sent, false);
    assert.equal(payload.draft.draft_id, pendingDraftId);

    // The draft was not claimed or marked as sent by the preview.
    assert.equal(getOutboundDraft(pendingDraftId)?.status, 'pending');
  });

  it('rejects reuse of an MCP session with a different API key', async () => {
    const reader = await connectMcp(READ_TOKEN);
    const sessionId = transports[transports.length - 1].sessionId;
    assert.ok(sessionId);
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${SEND_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
    await reader.close();
  });

  it('enforces read vs admin on the drafts API and supports browser-cookie approvals', async () => {
    const listRead = await fetch(`${base}/api/outbound/drafts?status=pending`, {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    });
    assert.equal(listRead.status, 200);
    const listed = (await listRead.json()) as { pending_count: number; drafts: Array<{ draft_id: string }> };
    assert.ok(listed.pending_count >= 1);
    assert.ok(listed.drafts.some((draft) => draft.draft_id === pendingDraftId));

    const noAuth = await fetch(`${base}/api/outbound/drafts`);
    assert.equal(noAuth.status, 401);
    await noAuth.arrayBuffer();

    const patchWithReadKey = await fetch(`${base}/api/outbound/drafts/${pendingDraftId}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${READ_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Should not be applied' }),
    });
    assert.equal(patchWithReadKey.status, 401);
    await patchWithReadKey.arrayBuffer();

    const approveWithReadKey = await fetch(`${base}/api/outbound/drafts/${pendingDraftId}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${READ_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ send: false }),
    });
    assert.equal(approveWithReadKey.status, 401);
    await approveWithReadKey.arrayBuffer();

    const patchWithCookie = await fetch(`${base}/api/outbound/drafts/${pendingDraftId}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hi Maya — still good for tomorrow?' }),
    });
    assert.equal(patchWithCookie.status, 200);
    const patched = (await patchWithCookie.json()) as { draft: { text: string; edited: boolean } };
    assert.equal(patched.draft.text, 'Hi Maya — still good for tomorrow?');
    assert.equal(patched.draft.edited, true);

    const approveWithoutSend = await fetch(`${base}/api/outbound/drafts/${pendingDraftId}/approve`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ send: false }),
    });
    assert.equal(approveWithoutSend.status, 200);
    const approved = (await approveWithoutSend.json()) as { status: string; draft: { status: string; approved_by: string; edited: boolean } };
    assert.equal(approved.status, 'approved');
    assert.equal(approved.draft.status, 'approved');
    assert.equal(approved.draft.approved_by, 'crm-session');
    assert.equal(approved.draft.edited, true);

    const secondCreated = await (await connectMcp(ADMIN_TOKEN)).callTool({
      name: 'create_outbound_draft',
      arguments: { recipient_number: '15550001111@s.whatsapp.net', text: 'Second draft to reject' },
    });
    const secondDraftId = (JSON.parse(textOf(secondCreated)) as { draft: { draft_id: string } }).draft
      .draft_id;
    const rejectWithCookie = await fetch(`${base}/api/outbound/drafts/${secondDraftId}/reject`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Not needed' }),
    });
    assert.equal(rejectWithCookie.status, 200);
    const rejected = (await rejectWithCookie.json()) as { status: string; draft: { status: string } };
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.draft.status, 'rejected');
    assert.equal(getOutboundDraft(secondDraftId)?.status, 'rejected');
  });

  it('returns a clear failure and marks a draft failed when WhatsApp is not connected', async () => {
    // Create a fresh draft through MCP as the admin key, then approve+send through the API.
    const admin = await connectMcp(ADMIN_TOKEN);
    const created = await admin.callTool({
      name: 'create_outbound_draft',
      arguments: {
        recipient_number: '15550001111@s.whatsapp.net',
        text: 'This one should fail because no WhatsApp socket is connected.',
      },
    });
    const draftId = (JSON.parse(textOf(created)) as { draft: { draft_id: string } }).draft.draft_id;

    const approveSend = await fetch(`${base}/api/outbound/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ send: true }),
    });
    assert.equal(approveSend.status, 502);
    const failed = (await approveSend.json()) as { error: string; draft: { status: string; error: string } };
    assert.match(failed.error, /not connected/i);
    assert.equal(failed.draft.status, 'failed');
    assert.match(failed.draft.error, /not connected/i);
  });

  it('redirects read-only API keys away from the QR pairing page', async () => {
    const withReadKey = await fetch(`${base}/qr`, {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
      redirect: 'manual',
    });
    assert.equal(withReadKey.status, 302);
    assert.match(withReadKey.headers.get('location') || '', /^\/profiles\?next=/);
    await withReadKey.arrayBuffer();
  });
});
