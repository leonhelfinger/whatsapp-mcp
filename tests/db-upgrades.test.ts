import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { ensureDirectories } from '../src/config.js';
import {
  buildFts5Query,
  closeDatabase,
  getDatabase,
  getMessageById,
  parseSearchTimestamp,
  saveMessage,
  searchMessages,
  updateMessageText,
  upsertChatRecord,
} from '../src/db/index.js';
import {
  enrichProfileForUi,
  enrichProfilesForUi,
  getProfileByJid,
  listProfiles,
  upsertProfileSmartMerge,
} from '../src/profiles/index.js';
import type { ChatMessage } from '../src/types.js';

function makeMsg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'text'>): ChatMessage {
  return {
    account_id: 'default',
    chat_jid: 'nina@s.whatsapp.net',
    sender_jid: 'nina@s.whatsapp.net',
    sender_name: 'Nina Berger',
    phone_number: null,
    timestamp: Date.parse('2026-01-10T12:00:00Z'),
    from_me: 0,
    is_read: 1,
    raw_json: null,
    ...partial,
  };
}

describe('messages FTS5 search', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-fts-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();

    saveMessage(makeMsg({ id: 'inv', text: 'Quarterly invoice 2026-014 attached' }));
    saveMessage(
      makeMsg({
        id: 'meet',
        text: 'Let us meet at 10:30 by the station',
        from_me: 1,
        sender_jid: 'me@s.whatsapp.net',
        sender_name: 'Me',
        timestamp: Date.parse('2026-02-10T12:00:00Z'),
      })
    );
    saveMessage(
      makeMsg({
        id: 'email',
        text: 'Send quotes to anna@example.com or call +43 660 123456',
        timestamp: Date.parse('2026-03-10T12:00:00Z'),
      })
    );
    saveMessage(
      makeMsg({
        id: 'merged-chat',
        text: 'The hut weekend is on saturday',
        chat_jid: 'nina-merged@lid',
        from_me: 1,
        sender_jid: 'me@s.whatsapp.net',
        sender_name: 'Me',
        timestamp: Date.parse('2026-03-11T12:00:00Z'),
      })
    );
    saveMessage(
      makeMsg({
        id: 'other-chat',
        text: 'The hut weekend is cancelled there',
        chat_jid: 'other@s.whatsapp.net',
        sender_jid: 'other@s.whatsapp.net',
        sender_name: 'Other Person',
        timestamp: Date.parse('2026-03-12T12:00:00Z'),
      })
    );
    saveMessage(
      makeMsg({
        id: 'work-copy',
        account_id: 'work',
        chat_jid: 'nina@s.whatsapp.net',
        text: 'invoice invoice only on the work account',
        timestamp: Date.parse('2026-04-01T12:00:00Z'),
      })
    );
    saveMessage(
      makeMsg({
        id: 'boundary-jan',
        text: 'boundary thing january',
        timestamp: Date.parse('2026-01-01T00:00:00Z'),
      })
    );
    saveMessage(
      makeMsg({
        id: 'boundary-mar',
        text: 'boundary thing march',
        timestamp: Date.parse('2026-03-01T00:00:00Z'),
      })
    );

    upsertChatRecord('nina@s.whatsapp.net', 'Nina Berger', null, null, null, 'default');
    upsertProfileSmartMerge({
      account_id: 'default',
      jid: 'nina@s.whatsapp.net',
      display_name: 'Nina Berger',
      merged_jids: ['nina-merged@lid'],
    });
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('sanitizes FTS5 operators and spaces into a quoted prefix query', () => {
    assert.equal(
      buildFts5Query('  Invoice 2026-014  '),
      '"invoice"* AND "2026"* AND "014"*'
    );
    assert.equal(buildFts5Query('"unbalanced - : @ + * () '), '"unbalanced"*');
    assert.equal(buildFts5Query('--- @@ +++ ""::'), null);
  });

  it('finds messages with punctuation-heavy queries without FTS syntax errors', () => {
    assert.ok(searchMessages('invoice 2026-014').some((m) => m.id === 'inv'));
    assert.ok(searchMessages('anna@example.com').some((m) => m.id === 'email'));
    assert.ok(searchMessages('10:30').some((m) => m.id === 'meet'));
    assert.deepEqual(searchMessages('--- @@ +++ "" ::'), []);
    assert.doesNotThrow(() => searchMessages('email +43 : "unbalanced'));
  });

  it('matches sender names through the same FTS index', () => {
    assert.ok(searchMessages('Nina Berger').some((m) => m.id === 'inv'));
  });

  it('follows inserts, upserts, text updates and deletes with the FTS triggers', () => {
    saveMessage(makeMsg({ id: 'trigger-1', text: 'zebrafish' }));
    assert.equal(searchMessages('zebrafish').some((m) => m.id === 'trigger-1'), true);

    saveMessage(makeMsg({ id: 'trigger-1', text: 'unicorn' }));
    assert.equal(searchMessages('zebrafish').length, 0);
    assert.equal(searchMessages('unicorn').some((m) => m.id === 'trigger-1'), true);

    updateMessageText('trigger-1', 'quasar', 'default');
    assert.equal(searchMessages('unicorn').length, 0);
    assert.equal(searchMessages('quasar').some((m) => m.id === 'trigger-1'), true);

    getDatabase()
      .prepare('DELETE FROM messages WHERE account_id = ? AND id = ?')
      .run('default', 'trigger-1');
    assert.equal(searchMessages('quasar').length, 0);
  });

  it('applies from_me, chat (with merged JIDs), after and before filters', () => {
    const mine = searchMessages('hut weekend', 30, 'default', { from_me: true });
    assert.deepEqual(mine.map((m) => m.id), ['merged-chat']);

    const fromNina = searchMessages('hut weekend', 30, 'default', { chat: 'Nina Berger' });
    assert.deepEqual(fromNina.map((m) => m.id), ['merged-chat']);
    assert.ok(!fromNina.some((m) => m.id === 'other-chat'));

    const after = searchMessages('boundary thing', 30, 'default', {
      after: '2026-02-01T00:00:00Z',
    });
    assert.deepEqual(after.map((m) => m.id), ['boundary-mar']);

    const before = searchMessages('boundary thing', 30, 'default', {
      before: Date.parse('2026-02-01T00:00:00Z'),
    });
    assert.deepEqual(before.map((m) => m.id), ['boundary-jan']);

    const inclusive = searchMessages('boundary thing', 30, 'default', {
      after: Date.parse('2026-01-01T00:00:00Z'),
      before: Date.parse('2026-01-01T00:00:00Z'),
    });
    assert.deepEqual(inclusive.map((m) => m.id), ['boundary-jan']);
  });

  it('keeps accounts isolated and supports account=all', () => {
    const workOnly = searchMessages('invoice', 30, 'work');
    assert.deepEqual(workOnly.map((m) => m.id), ['work-copy']);
    const all = searchMessages('invoice', 30, 'all');
    assert.ok(all.some((m) => m.account_id === 'work' && m.id === 'work-copy'));
    assert.ok(all.some((m) => m.account_id === 'default' && m.id === 'inv'));
  });

  it('parses ISO dates, numeric strings, Unix ms and rejects garbage', () => {
    assert.equal(parseSearchTimestamp('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(parseSearchTimestamp(123456), 123456);
    assert.equal(parseSearchTimestamp('123456'), 123456);
    assert.throws(() => parseSearchTimestamp('not a date'), /Invalid timestamp/i);
  });
});

describe('messages composite primary key migration', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-legacy-messages-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });

    const legacy = new Database(path.join(tmpDir, 'db', 'whatsapp.db'));
    legacy.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT 'default',
        chat_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL,
        sender_name TEXT,
        phone_number TEXT,
        text TEXT,
        timestamp INTEGER NOT NULL,
        from_me INTEGER NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT
      );
    `);
    legacy
      .prepare(`
        INSERT INTO messages (id, account_id, chat_jid, sender_jid, sender_name, text, timestamp, from_me, is_read)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        'legacy-1',
        'default',
        '15550001111@s.whatsapp.net',
        '15550001111@s.whatsapp.net',
        'Nina',
        'legacyneedle initial text',
        Date.now(),
        0,
        1
      );
    legacy.close();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('migrates to PRIMARY KEY (account_id, id), keeps the row and backfills FTS', () => {
    const db = getDatabase();
    const cols = db.prepare('PRAGMA table_info(messages)').all() as Array<{
      name: string;
      pk: number;
    }>;
    assert.equal(cols.find((c) => c.name === 'account_id')?.pk, 1);
    assert.equal(cols.find((c) => c.name === 'id')?.pk, 2);

    const objectTypes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all() as Array<{ name: string }>;
    const triggers = objectTypes.map((r) => r.name);
    assert.ok(triggers.includes('messages_ai'));
    assert.ok(triggers.includes('messages_ad'));
    assert.ok(triggers.includes('messages_au'));
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'messages_fts'").get()
    );

    assert.equal(getMessageById('legacy-1', 'default')?.text, 'legacyneedle initial text');
    assert.equal(searchMessages('legacyneedle').some((m) => m.id === 'legacy-1'), true);
  });

  it('allows two accounts to hold the same message id with different content', () => {
    saveMessage(
      makeMsg({
        id: 'legacy-1',
        account_id: 'work',
        text: 'work copy of legacy',
      })
    );

    const db = getDatabase();
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE id = ?')
      .get('legacy-1') as { n: number };
    assert.equal(count.n, 2);

    assert.equal(getMessageById('legacy-1', 'default')?.text, 'legacyneedle initial text');
    assert.equal(getMessageById('legacy-1', 'work')?.text, 'work copy of legacy');
    // When no account is given, the primary account wins.
    assert.equal(getMessageById('legacy-1')?.account_id, 'default');

    assert.equal(searchMessages('work copy').length, 1);
  });
});

describe('batched profile enrichment equivalence', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-batch-profiles-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();

    const jid = '436601234567@s.whatsapp.net';
    const merged = 'nina-merged@lid';
    saveMessage(makeMsg({ id: 'n1', chat_jid: jid, text: 'hello there', timestamp: 1000 }));
    saveMessage(
      makeMsg({
        id: 'n2',
        chat_jid: jid,
        text: 'hello back',
        from_me: 1,
        sender_jid: 'me@s.whatsapp.net',
        sender_name: 'Me',
        timestamp: 2000,
      })
    );
    saveMessage(
      makeMsg({
        id: 'n3',
        chat_jid: merged,
        text: 'latest from merged jid',
        from_me: 1,
        sender_jid: 'me@s.whatsapp.net',
        sender_name: 'Me',
        timestamp: 5000,
      })
    );
    saveMessage(
      makeMsg({
        id: 'n4',
        chat_jid: merged,
        text: 'from the merged jid',
        timestamp: 4000,
      })
    );
    // Same timestamp as n3, but inserted later: the higher rowid wins the tie.
    saveMessage(
      makeMsg({
        id: 'n5',
        chat_jid: jid,
        text: 'tie at the same timestamp',
        from_me: 1,
        sender_jid: 'me@s.whatsapp.net',
        sender_name: 'Me',
        timestamp: 5000,
      })
    );
    upsertProfileSmartMerge({
      account_id: 'default',
      jid,
      display_name: 'Nina Berger',
      merged_jids: [merged],
      is_group: false,
    });

    // A group profile gives us the "Sender: message" preview branch too.
    const groupJid = '120363000000001@g.us';
    saveMessage(
      makeMsg({
        id: 'g1',
        chat_jid: groupJid,
        text: 'see you at the hut',
        sender_name: 'Jonas',
        sender_jid: 'jonas@s.whatsapp.net',
        timestamp: 3000,
      })
    );
    upsertProfileSmartMerge({
      account_id: 'default',
      jid: groupJid,
      display_name: 'Hut Group',
      is_group: true,
    });
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('matches enrichProfileForUi for every profile and keeps merged JID totals', () => {
    const listed = listProfiles({ limit: 100 });
    assert.equal(listed.length, 2);
    const nina = listed.find((p) => p.display_name === 'Nina Berger');
    assert.ok(nina);
    assert.equal(nina.last_message_preview, 'You: tie at the same timestamp');
    assert.equal(nina.last_active_time, 5000);

    const raw = listed.map((profile) => getProfileByJid(profile.jid, profile.account_id)!);
    const expected = raw.map((profile) => enrichProfileForUi(profile, false));
    const batched = enrichProfilesForUi(raw);

    for (let i = 0; i < expected.length; i++) {
      assert.equal(batched[i].closeness_score, expected[i].closeness_score);
      assert.equal(batched[i].last_message_preview, expected[i].last_message_preview);
      assert.equal(batched[i].last_active_time, expected[i].last_active_time);
    }

    const group = batched.find((p) => p.display_name === 'Hut Group');
    assert.equal(group?.last_message_preview, 'Jonas: see you at the hut');
  });
});
