import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, saveMessage } from '../src/db/index.js';
import {
  getProfileByJid,
  markProfileRefreshedAfterReply,
  notifyNewMessageForProfiling,
  upsertProfileSmartMerge,
} from '../src/profiles/index.js';
import type { ChatMessage } from '../src/types.js';

function message(id: string, timestamp: number, chatJid: string): ChatMessage {
  return {
    id,
    account_id: 'default',
    chat_jid: chatJid,
    sender_jid: chatJid,
    sender_name: 'Alice',
    phone_number: null,
    text: 'Hello, are we still on for tomorrow?',
    timestamp,
    from_me: 0,
    is_read: 0,
    raw_json: null,
  };
}

describe('auto refresh profile after reply', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auto-refresh-reply-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('clears pending AI refresh and rebuilds the baseline after a reply', () => {
    const jid = 'reply-1@s.whatsapp.net';
    saveMessage(message('r1', Date.now() - 1000, jid));
    upsertProfileSmartMerge({
      account_id: 'default',
      jid,
      display_name: 'Alice',
      needs_ai_refresh: true,
      pending_new_messages: 3,
    });
    assert.equal(getProfileByJid(jid, 'default')?.pending_new_messages, 3);

    const refreshed = markProfileRefreshedAfterReply('default', jid);

    assert.equal(refreshed?.needs_ai_refresh, false);
    assert.equal(refreshed?.pending_new_messages, 0);
    assert.ok((refreshed?.last_ai_updated_at || 0) > 0);
    assert.equal(getProfileByJid(jid, 'default')?.needs_ai_refresh, false);
  });

  it('cancels a pending debounce timer for that conversation', () => {
    const jid = 'reply-2@s.whatsapp.net';
    const msg = message('r2', Date.now(), jid);
    saveMessage(msg);

    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let clearCalled = false;
    let scheduled = false;
    globalThis.setTimeout = ((handler: (...args: never[]) => void) => {
      scheduled = true;
      return { unref() {} } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = (() => {
      clearCalled = true;
    }) as unknown as typeof clearTimeout;
    try {
      notifyNewMessageForProfiling(msg);
      assert.equal(scheduled, true);
      markProfileRefreshedAfterReply('default', jid);
      assert.equal(clearCalled, true);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});
