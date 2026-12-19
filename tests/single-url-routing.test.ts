import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createAccountRecord } from '../src/db/accounts.js';
import { closeDatabase, getDatabase } from '../src/db/index.js';
import { upsertProfileSmartMerge } from '../src/profiles/index.js';
import { createServerApp } from '../src/server.js';

type ToolText = { content: Array<{ type: string; text?: string }> };

function parseToolJson(result: ToolText): Record<string, unknown> {
  const text = result.content.find((block) => block.type === 'text')?.text || '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('single-URL multi-account MCP routing', () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  let client: Client;
  const previousPublicUrl = process.env.PUBLIC_URL;
  const previousRateLimit = process.env.RATE_LIMIT_RPM;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-single-url-'));
    process.env.STORAGE_DIR = tmpDir;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    getDatabase();

    createAccountRecord('Work', 'work');
    upsertProfileSmartMerge({
      account_id: 'default',
      jid: '436601234567@s.whatsapp.net',
      display_name: 'Nina Berger',
      phone_number: '436601234567',
    });
    upsertProfileSmartMerge({
      account_id: 'work',
      jid: '436991122334@s.whatsapp.net',
      display_name: 'Tobias Kern',
      phone_number: '436991122334',
    });

    server = createServerApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
    process.env.PUBLIC_URL = base;

    client = new Client({ name: 'single-url-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  });

  after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
    delete process.env.RATE_LIMIT_RPM;
    if (previousPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = previousPublicUrl;
    if (previousRateLimit === undefined) delete process.env.RATE_LIMIT_RPM;
    else process.env.RATE_LIMIT_RPM = previousRateLimit;
  });

  it('removes the per-account /mcp/:accountId and /sse/:accountId routes', async () => {
    for (const suffix of ['/mcp/work', '/sse/work']) {
      const get = await fetch(`${base}${suffix}`);
      assert.equal(get.status, 404);
      await get.text();
      const post = await fetch(`${base}${suffix}`, { method: 'POST' });
      assert.equal(post.status, 404);
      await post.text();
    }
  });

  it('lists one shared MCP and SSE URL instead of per-account URLs', async () => {
    const result = (await client.callTool({
      name: 'list_whatsapp_accounts',
      arguments: {},
    })) as unknown as ToolText;
    const payload = parseToolJson(result) as {
      mcp_url: string;
      sse_url: string;
      primary_account_id: string;
      accounts: Array<Record<string, unknown>>;
    };

    assert.equal(payload.mcp_url, `${base}/mcp`);
    assert.equal(payload.sse_url, `${base}/sse`);
    assert.equal(payload.primary_account_id, 'default');
    assert.equal(payload.accounts.length, 2);
    for (const account of payload.accounts) {
      assert.equal('mcp_url' in account, false);
      assert.equal('sse_url' in account, false);
    }
    assert.ok(!JSON.stringify(payload).includes('/mcp/work'));
  });

  it('switches accounts with the account parameter on the same /mcp connection', async () => {
    const names = async (account?: string): Promise<string[]> => {
      const result = (await client.callTool({
        name: 'list_contact_profiles',
        arguments: account ? { account } : {},
      })) as unknown as ToolText;
      const payload = parseToolJson(result) as { profiles: Array<{ display_name: string }> };
      return payload.profiles.map((profile) => profile.display_name).sort();
    };

    assert.deepEqual(await names(), ['Nina Berger']);
    assert.deepEqual(await names('work'), ['Tobias Kern']);
    assert.deepEqual(await names('Work'), ['Tobias Kern']);
    assert.deepEqual(await names('all'), ['Nina Berger', 'Tobias Kern']);
  });

  it('does not pin a session from an ?account= query parameter', async () => {
    const queryClient = new Client({ name: 'single-url-query-test', version: '1.0.0' });
    await queryClient.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp?account=work`))
    );
    try {
      const result = (await queryClient.callTool({
        name: 'list_contact_profiles',
        arguments: {},
      })) as unknown as ToolText;
      const payload = parseToolJson(result) as { profiles: Array<{ display_name: string }> };
      assert.deepEqual(
        payload.profiles.map((profile) => profile.display_name),
        ['Nina Berger']
      );
    } finally {
      await queryClient.close();
    }
  });
});
