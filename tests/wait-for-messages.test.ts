import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getMessagesAfterCursor, saveMessage } from '../src/db/index.js';
import { emitLiveMessageEvent } from '../src/profiles/index.js';
import {
  encodeMessageCursor,
  waitForMessages,
} from '../src/mcp/message-wait.js';
import type { ChatMessage } from '../src/types.js';

function makeMessage(id: string, timestamp: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    account_id: 'default',
    chat_jid: 'chat@s.whatsapp.net',
    sender_jid: 'chat@s.whatsapp.net',
    sender_name: 'Chat',
    phone_number: null,
    text: `message ${id}`,
    timestamp,
    from_me: 0,
    is_read: 0,
    raw_json: null,
    ...overrides,
  };
}

describe('wait_for_messages', () => {
  let tmpDir: string;
  const base = Date.now() - 60_000;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-wait-messages-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('returns stored messages after a cursor immediately, including same-ms id ordering', () => {
    saveMessage(makeMessage('a', base + 1000));
    saveMessage(makeMessage('b', base + 1000));
    saveMessage(makeMessage('c', base + 1000));

    const cursor = encodeMessageCursor({ timestamp: base + 1000, id: 'a' });
    const backlog = getMessagesAfterCursor({ timestamp: base + 1000, id: 'a' }, 10, 'default');
    assert.deepEqual(backlog.map((message) => message.id), ['b', 'c']);

    return waitForMessages({
      accountId: 'default',
      cursor,
      timeoutMs: 50,
      limit: 10,
    }).then((result) => {
      assert.equal(result.timed_out, false);
      assert.deepEqual(result.messages.map((message) => message.id), ['b', 'c']);
    });
  });

  it('resolves from the live event bus before the timeout', async () => {
    const wait = waitForMessages({
      accountId: 'default',
      timeoutMs: 1000,
      limit: 10,
    });

    setTimeout(() => {
      const message = makeMessage('live-1', Date.now());
      saveMessage(message);
      emitLiveMessageEvent(message);
    }, 20);

    const result = await wait;
    assert.equal(result.timed_out, false);
    assert.deepEqual(result.messages.map((message) => message.id), ['live-1']);
  });

  it('filters by chat and ignores outgoing messages by default', async () => {
    const wait = waitForMessages({
      accountId: 'default',
      chatJid: 'target@s.whatsapp.net',
      timeoutMs: 1000,
      limit: 10,
    });

    setTimeout(() => {
      const out = makeMessage('from-me', Date.now(), {
        chat_jid: 'target@s.whatsapp.net',
        from_me: 1,
      });
      saveMessage(out);
      emitLiveMessageEvent(out);

      const other = makeMessage('other-chat', Date.now(), {
        chat_jid: 'other@s.whatsapp.net',
      });
      saveMessage(other);
      emitLiveMessageEvent(other);

      const target = makeMessage('wanted', Date.now(), {
        chat_jid: 'target@s.whatsapp.net',
      });
      saveMessage(target);
      emitLiveMessageEvent(target);
    }, 20);

    const result = await wait;
    assert.deepEqual(result.messages.map((message) => message.id), ['wanted']);
  });

  it('times out without returning old messages and keeps the cursor usable', async () => {
    const cursor = encodeMessageCursor({ timestamp: Date.now() + 60_000, id: '' });
    const result = await waitForMessages({
      accountId: 'default',
      cursor,
      timeoutMs: 30,
      limit: 10,
    });
    assert.equal(result.timed_out, true);
    assert.equal(result.messages.length, 0);
    assert.equal(typeof result.cursor, 'string');

    assert.throws(
      () => waitForMessages({ accountId: 'default', cursor: 'not-a-cursor', timeoutMs: 1, limit: 1 }),
      /Invalid message cursor/
    );
  });
});
