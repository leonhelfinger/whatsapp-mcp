import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, saveMessage } from '../src/db/index.js';
import {
  getProfileByJid,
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
    text: 'Hello there, can we talk?',
    timestamp,
    from_me: 0,
    is_read: 0,
    raw_json: null,
  };
}

/** Run the debounced notifier without waiting five real minutes. */
function flushDebouncedNotification(callback: () => void): void {
  const originalSetTimeout = globalThis.setTimeout;
  let captured: (() => void) | null = null;
  globalThis.setTimeout = ((handler: (...args: never[]) => void) => {
    captured = () => handler();
    return { unref() {} } as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout;
  try {
    callback();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.ok(captured, 'expected the notifier to schedule a debounced callback');
  captured();
}

describe('AI refresh debounce', () => {
  let tmpDir: string;
  const jid = 'ai-refresh@s.whatsapp.net';
  let firstMessage: ChatMessage;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ai-refresh-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    firstMessage = message('ai-1', Date.now() - 1000, jid);
    saveMessage(firstMessage);
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('does not re-flag a profile after the AI already processed its pending message', () => {
    upsertProfileSmartMerge({
      account_id: 'default',
      jid,
      display_name: 'Alice',
      is_ai_update: true,
    });
    assert.equal(getProfileByJid(jid, 'default')?.needs_ai_refresh, false);

    flushDebouncedNotification(() => notifyNewMessageForProfiling(firstMessage));

    const profile = getProfileByJid(jid, 'default');
    assert.equal(profile?.needs_ai_refresh, false);
    assert.equal(profile?.pending_new_messages, 0);
  });

  it('still marks the profile when a message is newer than the last AI update', () => {
    const newer = message('ai-2', Date.now() + 1000, jid);
    saveMessage(newer);
    flushDebouncedNotification(() => notifyNewMessageForProfiling(newer));

    const profile = getProfileByJid(jid, 'default');
    assert.equal(profile?.needs_ai_refresh, true);
    assert.equal(profile?.pending_new_messages, 1);
  });
});
