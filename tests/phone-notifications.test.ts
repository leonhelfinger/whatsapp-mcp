import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WHATSAPP_SOCKET_OPTIONS } from '../src/whatsapp/socket-options.js';

describe('WhatsApp phone notification compatibility', () => {
  it('does not announce an available presence when a socket opens', () => {
    // Baileys defaults this to true. WhatsApp suppresses phone push
    // notifications while a linked device says it is available.
    assert.equal(WHATSAPP_SOCKET_OPTIONS.markOnlineOnConnect, false);
  });

  it('keeps the existing history sync and link preview behavior', () => {
    assert.equal(WHATSAPP_SOCKET_OPTIONS.syncFullHistory, true);
    assert.equal(WHATSAPP_SOCKET_OPTIONS.shouldSyncHistoryMessage(), true);
    assert.equal(WHATSAPP_SOCKET_OPTIONS.generateHighQualityLinkPreview, true);
  });
});
