import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories, resolvePaths } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import {
  getHealthDiagnostics,
  noteConnectionEvent,
} from '../src/health.js';
import { formatHealthAlert, healthWarningKey } from '../src/health-alerts.js';

describe('health diagnostics', () => {
  let tmpDir: string;
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-health-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('reports message and inbound-activity timestamps', () => {
    saveMessage({
      id: 'health-out',
      account_id: 'default',
      chat_jid: 'chat@s.whatsapp.net',
      sender_jid: 'me@s.whatsapp.net',
      sender_name: null,
      phone_number: null,
      text: 'outbound',
      timestamp: now - 5 * 60 * 1000,
      from_me: 1,
      is_read: 1,
      raw_json: null,
    });
    saveMessage({
      id: 'health-in',
      account_id: 'default',
      chat_jid: 'chat@s.whatsapp.net',
      sender_jid: 'chat@s.whatsapp.net',
      sender_name: 'Chat',
      phone_number: null,
      text: 'inbound',
      timestamp: now - 10 * 60 * 1000,
      from_me: 0,
      is_read: 0,
      raw_json: null,
    });

    const paths = resolvePaths();
    const result = getHealthDiagnostics({
      storageDir: paths.storageDir,
      dbPath: paths.dbPath,
      accounts: [],
      now,
    });

    assert.equal(result.last_message_at, new Date(now - 5 * 60 * 1000).toISOString());
    assert.equal(result.last_inbound_message_at, new Date(now - 10 * 60 * 1000).toISOString());
    assert.equal(result.seconds_since_last_inbound, 600);
    assert.equal(result.storage.accessible, true);
    assert.ok((result.storage.free_bytes || 0) > 0);
  });

  it('reports QR-ready and inbound-silence warnings and retains the last connection event', () => {
    noteConnectionEvent(now - 60_000);
    const paths = resolvePaths();
    const result = getHealthDiagnostics({
      storageDir: paths.storageDir,
      dbPath: paths.dbPath,
      accounts: [
        {
          accountId: 'swiss-work',
          label: 'Swiss work',
          connected: false,
          state: 'qr_ready',
          qrCode: 'qr-data',
        },
      ],
      now,
      inboundSilenceHours: 0.1,
    });

    assert.deepEqual(result.accounts_needing_qr, ['swiss-work']);
    assert.equal(result.last_connection_event_at, new Date(now - 60_000).toISOString());
    assert.ok(result.warnings.some((warning) => warning.code === 'account_qr_ready'));
    assert.ok(result.warnings.some((warning) => warning.code === 'inbound_silence'));
  });

  it('formats alerts for WhatsApp and gives each warning a stable key', () => {
    const warning = {
      code: 'account_qr_ready' as const,
      account_id: 'swiss-work',
      message: 'Account "Swiss work" needs QR pairing.',
    };
    assert.equal(healthWarningKey(warning), 'account_qr_ready:swiss-work');
    assert.match(formatHealthAlert(warning), /needs QR pairing/);
    assert.match(formatHealthAlert(warning), /\/profiles/);
  });
});
