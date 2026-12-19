import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  closeDatabase,
  createAccountRecord,
  deleteAccountRecord,
  getChatHistory,
  getUnreadMessages,
  listWhatsAppAccounts,
  resolveAccountIdFromDb,
  saveMessage,
  searchMessages,
} from '../src/db/index.js';
import {
  getProfileByJid,
  listProfiles,
  mergeContactProfiles,
  rebuildContactProfile,
  upsertProfileSmartMerge,
} from '../src/profiles/index.js';

describe('db & profiles multi-account integration', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mcp-test-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('creates accounts, resolves by label/id, and deletes secondary accounts safely', () => {
    const initial = listWhatsAppAccounts();
    assert.equal(initial.length, 1);
    assert.equal(initial[0].id, 'default');

    const work = createAccountRecord('Work Phone');
    assert.equal(work.id, 'work-phone');
    assert.equal(resolveAccountIdFromDb('Work Phone'), 'work-phone');
    assert.equal(resolveAccountIdFromDb('work-phone'), 'work-phone');

    assert.equal(deleteAccountRecord('default'), false);
    assert.equal(deleteAccountRecord(work.id), true);
  });

  it('isolates messages and profiles for the same JID across multiple accounts', () => {
    const work = createAccountRecord('Work');
    const sharedJid = '15550001111@s.whatsapp.net';
    const now = Date.now();

    saveMessage({
      id: 'msg-personal-1',
      account_id: 'default',
      chat_jid: sharedJid,
      sender_jid: sharedJid,
      sender_name: 'Katrin Bauer',
      phone_number: '15550001111',
      text: 'Hey wanna grab coffee this weekend?',
      timestamp: now - 2000,
      from_me: 0,
      is_read: 0,
    });

    saveMessage({
      id: 'msg-work-1',
      account_id: work.id,
      chat_jid: sharedJid,
      sender_jid: sharedJid,
      sender_name: 'Katrin Bauer',
      phone_number: '15550001111',
      text: 'Please review the Q4 architecture RFC before Monday.',
      timestamp: now - 1000,
      from_me: 0,
      is_read: 0,
    });

    const defaultHist = getChatHistory(sharedJid, 10, 'default');
    const workHist = getChatHistory(sharedJid, 10, work.id);
    assert.equal(defaultHist.messages.length, 1);
    assert.equal(workHist.messages.length, 1);
    assert.ok(defaultHist.messages[0].text.includes('coffee'));
    assert.ok(workHist.messages[0].text.includes('architecture RFC'));

    const workUnread = getUnreadMessages(10, true, work.id);
    assert.equal(workUnread.length, 1);
    assert.equal(workUnread[0].id, 'msg-work-1');

    // Personal unread should remain unread
    const personalUnread = getUnreadMessages(10, false, 'default');
    assert.equal(personalUnread.length, 1);
    assert.equal(personalUnread[0].id, 'msg-personal-1');

    // Global search works across all accounts or filtered by account
    assert.equal(searchMessages('architecture', 10, 'default').length, 0);
    assert.equal(searchMessages('architecture', 10, 'all').length, 1);

    // Profiles are scoped by (account_id, jid)
    upsertProfileSmartMerge({
      account_id: 'default',
      jid: sharedJid,
      display_name: 'Maya (Personal)',
      relationship: 'Close friend',
      is_ai_update: true,
    });
    upsertProfileSmartMerge({
      account_id: work.id,
      jid: sharedJid,
      display_name: 'Maya (Design Lead)',
      relationship: 'Work collaborator',
      is_ai_update: true,
    });

    const pDefault = getProfileByJid(sharedJid, 'default');
    const pWork = getProfileByJid(sharedJid, work.id);
    assert.equal(pDefault?.relationship, 'Close friend');
    assert.equal(pWork?.relationship, 'Work collaborator');
    assert.equal(listProfiles({ account_id: work.id }).length, 1);
    assert.equal(listProfiles({ account_id: 'all' }).length, 2);
  });

  it('protects pinned notes and pinned labels from AI overwrites and merges duplicate JIDs', () => {
    const jidA = '15552223333@s.whatsapp.net';
    const jidB = '8844221100@lid';
    const now = Date.now();

    saveMessage({
      id: 'm-a1',
      account_id: 'default',
      chat_jid: jidA,
      sender_jid: jidA,
      sender_name: 'Daniel Reiter',
      phone_number: '15552223333',
      text: 'Sending over my IBAN now',
      timestamp: now - 5000,
      from_me: 0,
      is_read: 1,
    });
    saveMessage({
      id: 'm-a2',
      account_id: 'default',
      chat_jid: jidA,
      sender_jid: 'me',
      sender_name: 'Me',
      phone_number: null,
      text: 'Got it, thank you very much!',
      timestamp: now - 4000,
      from_me: 1,
      is_read: 1,
    });
    saveMessage({
      id: 'm-b1',
      account_id: 'default',
      chat_jid: jidB,
      sender_jid: jidB,
      sender_name: 'Daniel Reiter',
      phone_number: null,
      text: 'Alt device ping',
      timestamp: now - 3000,
      from_me: 0,
      is_read: 1,
    });

    rebuildContactProfile(jidA, { accountId: 'default' });
    rebuildContactProfile(jidB, { accountId: 'default' });

    // User pins notes & labels
    upsertProfileSmartMerge({
      account_id: 'default',
      jid: jidA,
      pinned_notes: 'Always write concisely',
      pinned_labels: ['VIP'],
      allow_overwrite_pinned: true,
    });

    // AI update tries to overwrite pinned fields without allow_overwrite_pinned
    const afterAi = upsertProfileSmartMerge({
      account_id: 'default',
      jid: jidA,
      pinned_notes: 'Attempted overwrite',
      pinned_labels: ['Other'],
      shared_details: [{ type: 'bank', label: 'Demo IBAN', value: 'DE89370400440532013000' }],
      is_ai_update: true,
    });

    assert.equal(afterAi.pinned_notes, 'Always write concisely');
    assert.deepEqual(afterAi.pinned_labels, ['VIP']);
    assert.equal(afterAi.shared_details.length, 1);

    const merged = mergeContactProfiles(jidA, jidB, 'default');
    assert.ok(merged);
    assert.ok(merged.merged_jids.includes(jidB));
    assert.equal(getProfileByJid(jidB, 'default')?.jid, jidA);
  });
});
