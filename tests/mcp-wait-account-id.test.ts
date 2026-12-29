import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, saveMessage } from '../src/db/index.js';
import { encodeMessageCursor } from '../src/mcp/message-wait.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';

type Block = { type: string; text?: string };

function textOf(result: { content?: unknown }): string {
  const content = result.content as Block[] | undefined;
  return content?.find((block) => block.type === 'text')?.text || '';
}

describe('wait_for_messages account attribution', () => {
  let tmpDir: string;
  let client: Client;
  let closeServer: () => Promise<void>;
  const base = Date.now() - 10_000;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-wait-account-id-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();

    saveMessage({
      id: 'all-default-1',
      account_id: 'default',
      chat_jid: '15551110001@s.whatsapp.net',
      sender_jid: '15551110001@s.whatsapp.net',
      sender_name: 'Maya',
      phone_number: '15551110001',
      text: 'message from the default account',
      timestamp: base + 1000,
      from_me: 0,
      is_read: 0,
    });
    saveMessage({
      id: 'all-silke-1',
      account_id: 'silke',
      chat_jid: '15551110002@s.whatsapp.net',
      sender_jid: '15551110002@s.whatsapp.net',
      sender_name: 'Silke',
      phone_number: '15551110002',
      text: 'message from silke',
      timestamp: base + 2000,
      from_me: 0,
      is_read: 0,
    });

    const server = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'wa-wait-account-test', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    closeServer = () => server.close();
  });

  after(async () => {
    await client.close();
    await closeServer?.();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('includes account_id on every wait_for_messages result with account="all"', async () => {
    const result = await client.callTool({
      name: 'wait_for_messages',
      arguments: {
        account: 'all',
        cursor: encodeMessageCursor({ timestamp: 0, id: '' }),
        timeout_seconds: 1,
        limit: 10,
      },
    });
    assert.notEqual(result.isError, true);
    const payload = JSON.parse(textOf(result)) as {
      messages: Array<{ id: string; account_id?: string; text: string }>;
    };
    const byId = new Map(payload.messages.map((message) => [message.id, message]));
    assert.equal(byId.get('all-default-1')?.account_id, 'default');
    assert.equal(byId.get('all-silke-1')?.account_id, 'silke');
    assert.ok(
      payload.messages.every(
        (message) => typeof message.account_id === 'string' && message.account_id.length > 0
      )
    );
  });

  it('keeps account_id when the wait is restricted to one account', async () => {
    const result = await client.callTool({
      name: 'wait_for_messages',
      arguments: {
        account: 'default',
        cursor: encodeMessageCursor({ timestamp: 0, id: '' }),
        timeout_seconds: 1,
        limit: 10,
      },
    });
    assert.notEqual(result.isError, true);
    const payload = JSON.parse(textOf(result)) as {
      messages: Array<{ id: string; account_id?: string }>;
    };
    assert.equal(payload.messages.length, 1);
    assert.equal(payload.messages[0].id, 'all-default-1');
    assert.equal(payload.messages[0].account_id, 'default');
  });
});
