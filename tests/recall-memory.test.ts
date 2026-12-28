import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import {
  closeDatabase,
  getMessageContext,
  saveMessage,
  searchMessages,
} from '../src/db/index.js';
import {
  listConversationMemories,
  saveConversationMemory,
} from '../src/conversation-memory.js';
import type { ChatMessage } from '../src/types.js';

function message(
  id: string,
  timestamp: number,
  fromMe: boolean,
  text: string,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    id,
    account_id: 'default',
    chat_jid: 'chat@s.whatsapp.net',
    sender_jid: fromMe ? 'me@s.whatsapp.net' : 'chat@s.whatsapp.net',
    sender_name: fromMe ? 'Me' : 'Chat',
    phone_number: null,
    text,
    timestamp,
    from_me: fromMe ? 1 : 0,
    is_read: fromMe ? 1 : 0,
    raw_json: null,
    ...extra,
  };
}

describe('conversation recall and memory', () => {
  let tmpDir: string;
  const base = Date.now() - 60_000;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-recall-memory-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    saveMessage(message('m1', base + 1, false, 'Are we meeting?'));
    saveMessage(message('m2', base + 2, true, 'Yes at six'));
    saveMessage(message('m3', base + 3, false, 'Perfect, see you'));
    saveMessage(message('m4', base + 4, false, 'Are we meeting too?', { chat_jid: 'other@s.whatsapp.net' }));
    saveMessage(
      message('m5', base + 5, false, 'Look at this photo', {
        raw_json: JSON.stringify({ message: { imageMessage: { caption: 'photo' } } }),
      })
    );
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('filters search results to unanswered incoming messages', () => {
    const rows = searchMessages('meeting', 20, 'default', { unanswered: true });
    assert.deepEqual(rows.map((row) => row.id), ['m4']);
  });

  it('filters search results to messages with media', () => {
    const withMedia = searchMessages('photo', 20, 'default', { has_media: true });
    assert.deepEqual(withMedia.map((row) => row.id), ['m5']);
  });

  it('returns the messages around a target in chronological order', () => {
    const context = getMessageContext('m2', 'default', 1, 1);
    assert.ok(context);
    assert.equal(context.target.id, 'm2');
    assert.deepEqual(context.before.map((row) => row.id), ['m1']);
    assert.deepEqual(context.after.map((row) => row.id), ['m3']);
  });

  it('stores conversation memories per chat and filters them', () => {
    const saved = saveConversationMemory('default', 'chat@s.whatsapp.net', 'Prefers no calls', ['preference']);
    assert.equal(saved.note, 'Prefers no calls');
    assert.deepEqual(saved.tags, ['preference']);
    saveConversationMemory('default', 'other@s.whatsapp.net', 'Awaiting pricing');

    assert.equal(listConversationMemories('default').length, 2);
    const scoped = listConversationMemories('default', 'chat@s.whatsapp.net');
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].note, 'Prefers no calls');
  });
});
