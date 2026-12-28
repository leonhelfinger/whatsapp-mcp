import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, listRecentChats, saveMessage } from '../src/db/index.js';
import {
  getInboxWorkflow,
  getChatWorkflow,
  markChatRead,
  updateChatWorkflow,
} from '../src/workflow.js';
import type { ChatMessage } from '../src/types.js';

function message(
  id: string,
  timestamp: number,
  fromMe: boolean,
  text: string,
  overrides: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    id,
    account_id: 'default',
    chat_jid: 'a@s.whatsapp.net',
    sender_jid: fromMe ? 'me@s.whatsapp.net' : 'a@s.whatsapp.net',
    sender_name: fromMe ? 'Me' : 'Alice',
    phone_number: null,
    text,
    timestamp,
    from_me: fromMe ? 1 : 0,
    is_read: fromMe ? 1 : 0,
    raw_json: null,
    ...overrides,
  };
}

describe('inbox workflow', () => {
  let tmpDir: string;
  const base = Date.now() - 60_000;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inbox-workflow-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    saveMessage(message('a1', base + 1, false, 'Can you reply today?'));
    saveMessage(message('b1', base + 2, false, 'Hello there', { chat_jid: 'b@s.whatsapp.net' }));
    saveMessage(message('b2', base + 3, true, 'Hi back', { chat_jid: 'b@s.whatsapp.net' }));
    saveMessage(message('c1', base + 4, false, 'Read already', { chat_jid: 'c@s.whatsapp.net', is_read: 1 }));
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('returns unread chats with awaiting-reply state', () => {
    const inbox = getInboxWorkflow('default', { onlyUnread: true });
    assert.deepEqual(new Set(inbox.map((item) => item.chat_jid)), new Set(['a@s.whatsapp.net', 'b@s.whatsapp.net']));
    const a = inbox.find((item) => item.chat_jid === 'a@s.whatsapp.net');
    const b = inbox.find((item) => item.chat_jid === 'b@s.whatsapp.net');
    assert.equal(a?.awaiting_reply, true);
    assert.equal(a?.suggested_next_action, 'reply');
    assert.equal(b?.awaiting_reply, false);
  });

  it('persists workflow fields and pins a chat as the first inbox item', () => {
    const updated = updateChatWorkflow('default', 'a@s.whatsapp.net', {
      pinned: true,
      task: 'Reply about the weekend',
    });
    assert.equal(updated.pinned, true);
    assert.equal(getChatWorkflow('default', 'a@s.whatsapp.net').task, 'Reply about the weekend');
    const inbox = getInboxWorkflow('default', { onlyUnread: true });
    assert.equal(inbox[0].chat_jid, 'a@s.whatsapp.net');
  });

  it('marks a chat read and clears its unread counter', () => {
    const changed = markChatRead('default', 'a@s.whatsapp.net');
    assert.equal(changed, 1);
    const chat = listRecentChats(10, 'default').find((entry) => entry.jid === 'a@s.whatsapp.net');
    assert.equal(chat?.unread_count, 0);
    assert.equal(getInboxWorkflow('default', { onlyUnread: true }).some((item) => item.chat_jid === 'a@s.whatsapp.net'), false);
  });

  it('hides muted, snoozed and done chats from the inbox unless requested', () => {
    updateChatWorkflow('default', 'a@s.whatsapp.net', {
      muted: true,
      snoozed_until: Date.now() + 60_000,
    });
    assert.equal(
      getInboxWorkflow('default', { onlyUnread: false }).some((item) => item.chat_jid === 'a@s.whatsapp.net'),
      false
    );
    assert.equal(
      getInboxWorkflow('default', { onlyUnread: false, includeMuted: true }).some(
        (item) => item.chat_jid === 'a@s.whatsapp.net'
      ),
      false
    );
    assert.equal(
      getInboxWorkflow('default', { onlyUnread: false, includeMuted: true, includeSnoozed: true }).some(
        (item) => item.chat_jid === 'a@s.whatsapp.net'
      ),
      true
    );
    updateChatWorkflow('default', 'a@s.whatsapp.net', { snoozed_until: null, muted: false, status: 'done' });
    assert.equal(
      getInboxWorkflow('default', { onlyUnread: false }).some((item) => item.chat_jid === 'a@s.whatsapp.net'),
      false
    );
    assert.equal(
      getInboxWorkflow('default', { onlyUnread: false, includeDone: true }).some(
        (item) => item.chat_jid === 'a@s.whatsapp.net'
      ),
      true
    );
  });
});
