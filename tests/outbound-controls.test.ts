import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase } from '../src/db/index.js';
import {
  deliveryStateFromBaileysStatus,
  getMessageDeliveryState,
  isOutboundOptedOut,
  listOutboundAudit,
  listOutboundOptOuts,
  recordMessageDeliveryState,
  recordOutboundAudit,
  setOutboundOptOut,
  clearOutboundOptOut,
} from '../src/outbound-controls.js';

describe('outbound safety controls', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbound-controls-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('records and lists recent outbound audit entries', () => {
    recordOutboundAudit({
      accountId: 'primary',
      tool: 'send_whatsapp_message',
      status: 'sent',
      recipientJid: 'a@s.whatsapp.net',
      messageId: 'm-1',
      detail: 'hello',
    });
    recordOutboundAudit({
      accountId: 'work',
      tool: 'send_media',
      status: 'failed',
      recipientJid: 'b@s.whatsapp.net',
      detail: 'no connection',
    });

    assert.equal(listOutboundAudit(10, 'primary').length, 1);
    assert.equal(listOutboundAudit(10, 'work')[0].status, 'failed');
    assert.equal(listOutboundAudit(10).length, 2);
  });

  it('maintains per-account outbound opt-outs and honors a global wildcard', () => {
    setOutboundOptOut('primary', 'blocked@s.whatsapp.net', 'asked to stop');
    assert.equal(isOutboundOptedOut('primary', 'blocked@s.whatsapp.net'), true);
    assert.equal(isOutboundOptedOut('work', 'blocked@s.whatsapp.net'), false);
    assert.equal(listOutboundOptOuts('primary')[0].reason, 'asked to stop');

    setOutboundOptOut('*', 'global@s.whatsapp.net');
    assert.equal(isOutboundOptedOut('work', 'global@s.whatsapp.net'), true);

    assert.equal(clearOutboundOptOut('primary', 'blocked@s.whatsapp.net'), true);
    assert.equal(isOutboundOptedOut('primary', 'blocked@s.whatsapp.net'), false);
  });

  it('maps Baileys status numbers and tracks delivery state without downgrade', () => {
    assert.equal(deliveryStateFromBaileysStatus(2), 'sent');
    assert.equal(deliveryStateFromBaileysStatus(3), 'delivered');
    assert.equal(deliveryStateFromBaileysStatus(4), 'read');
    assert.equal(deliveryStateFromBaileysStatus(5), 'read');
    assert.equal(deliveryStateFromBaileysStatus(undefined), 'unknown');

    recordMessageDeliveryState('primary', 'message-1', 'sent');
    recordMessageDeliveryState('primary', 'message-1', 'delivered');
    recordMessageDeliveryState('primary', 'message-1', 'sent');
    assert.equal(getMessageDeliveryState('primary', 'message-1'), 'delivered');
    assert.equal(getMessageDeliveryState('work', 'message-1'), null);
  });
});
