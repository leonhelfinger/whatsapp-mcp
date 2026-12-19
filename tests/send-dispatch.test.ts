import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, getMessageById, saveMessage } from '../src/db/index.js';
import type { AccountRuntime } from '../src/whatsapp/index.js';
import { sendWhatsAppMedia, sendWhatsAppMessage } from '../src/whatsapp/index.js';

interface SentCall {
  jid: string;
  content: Record<string, unknown>;
  options: Record<string, unknown> | undefined;
}

function makeRuntime(sent: SentCall[]): AccountRuntime {
  let sentCount = 0;
  const sock = {
    user: { id: 'me@s.whatsapp.net', name: 'Me' },
    sendMessage: async (
      jid: string,
      content: Record<string, unknown>,
      options?: Record<string, unknown>
    ) => {
      sent.push({ jid, content, options });
      sentCount += 1;
      let message: Record<string, unknown> = {};
      if (typeof content.text === 'string') {
        message = { conversation: content.text };
      } else if (content.image) {
        message = {
          imageMessage: { caption: content.caption, mimetype: content.mimetype },
        };
      } else if (content.document) {
        message = {
          documentMessage: {
            caption: content.caption,
            fileName: content.fileName,
            mimetype: content.mimetype,
          },
        };
      } else if (content.audio) {
        message = {
          audioMessage: { ptt: content.ptt, mimetype: content.mimetype, seconds: 1 },
        };
      } else if (content.video) {
        message = {
          videoMessage: { caption: content.caption, mimetype: content.mimetype },
        };
      }
      return {
        key: { id: `sent-${sentCount}`, remoteJid: jid, fromMe: true },
        message,
      };
    },
  };

  return {
    accountId: 'default',
    sock: sock as never,
    status: { connected: true } as never,
    currentQr: null,
    reconnectTimer: null,
    groupSyncInterval: null,
    stopped: false,
  };
}

describe('outbound send dispatch', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-send-dispatch-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();

    saveMessage({
      id: 'q-src',
      account_id: 'default',
      chat_jid: 'chat-a@s.whatsapp.net',
      sender_jid: 'chat-a@s.whatsapp.net',
      sender_name: 'Nina Berger',
      phone_number: null,
      text: 'Original message',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 1,
      raw_json: JSON.stringify({
        key: { remoteJid: 'chat-a@s.whatsapp.net', fromMe: false, id: 'q-src' },
        message: { conversation: 'Original message' },
      }),
    });
    saveMessage({
      id: 'q-other',
      account_id: 'default',
      chat_jid: 'chat-b@s.whatsapp.net',
      sender_jid: 'chat-b@s.whatsapp.net',
      sender_name: 'Other Person',
      phone_number: null,
      text: 'Another chat message',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 1,
      raw_json: JSON.stringify({
        key: { remoteJid: 'chat-b@s.whatsapp.net', fromMe: false, id: 'q-other' },
        message: { conversation: 'Another chat message' },
      }),
    });
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('passes the stored quoted message to Baileys and persists the sent reply', async () => {
    const sent: SentCall[] = [];
    const runtime = makeRuntime(sent);

    const result = await sendWhatsAppMessage(
      'chat-a@s.whatsapp.net',
      'reply text',
      'default',
      'q-src',
      runtime
    );

    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, 'chat-a@s.whatsapp.net');
    assert.equal(sent[0].content.text, 'reply text');
    const quoted = sent[0].options?.quoted as { message?: { conversation?: string } } | undefined;
    assert.equal(quoted?.message?.conversation, 'Original message');
    assert.equal(result.replyToMessageId, 'q-src');
    assert.equal(getMessageById(result.messageId, 'default')?.text, 'reply text');

    await assert.rejects(
      sendWhatsAppMessage(
        'chat-a@s.whatsapp.net',
        'wrong chat quote',
        'default',
        'q-other',
        runtime
      ),
      /different chat/i
    );
    assert.equal(sent.length, 1);
  });

  it('sends a text message without quote options when no reply id is passed', async () => {
    const sent: SentCall[] = [];
    await sendWhatsAppMessage(
      'chat-a@s.whatsapp.net',
      'no quote',
      'default',
      undefined,
      makeRuntime(sent)
    );
    assert.equal(sent[0].options, undefined);
  });

  it('dispatches image media with quoted options and saves the message row', async () => {
    const sent: SentCall[] = [];
    const runtime = makeRuntime(sent);
    const file = path.join(tmpDir, 'photo.png');
    const bytes = Buffer.from([137, 80, 78, 71]);
    fs.writeFileSync(file, bytes);

    const result = await sendWhatsAppMedia(
      {
        recipientIdentifier: 'chat-a@s.whatsapp.net',
        mediaType: 'image',
        source: file,
        caption: 'Look at this',
        accountIdentifier: 'default',
        replyToMessageId: 'q-src',
      },
      runtime
    );

    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].content.image, bytes);
    assert.equal(sent[0].content.caption, 'Look at this');
    assert.equal(sent[0].content.mimetype, 'image/png');
    assert.ok(sent[0].options?.quoted);
    assert.equal(result.mediaType, 'image');
    assert.equal(result.fileName, 'photo.png');
    assert.equal(result.fileSize, bytes.length);
    const stored = getMessageById(result.messageId, 'default');
    assert.ok(stored);
    assert.match(stored.text, /Look at this/);
  });

  it('dispatches documents with file_name and audio with ptt', async () => {
    const sent: SentCall[] = [];
    const runtime = makeRuntime(sent);
    const file = path.join(tmpDir, 'file.bin');
    fs.writeFileSync(file, Buffer.from('abc'));

    await sendWhatsAppMedia(
      {
        recipientIdentifier: 'chat-a@s.whatsapp.net',
        mediaType: 'document',
        source: file,
        fileName: 'report.pdf',
        mimetype: 'application/pdf',
      },
      runtime
    );
    assert.equal(sent[0].content.fileName, 'report.pdf');
    assert.equal(sent[0].content.mimetype, 'application/pdf');

    await sendWhatsAppMedia(
      {
        recipientIdentifier: 'chat-a@s.whatsapp.net',
        mediaType: 'audio',
        source: file,
        ptt: true,
        mimetype: 'audio/ogg',
      },
      runtime
    );
    assert.equal(sent[1].content.ptt, true);
    assert.equal(sent[1].content.mimetype, 'audio/ogg');
  });

  it('rejects missing sources and invalid media types before calling the socket', async () => {
    const sent: SentCall[] = [];
    const runtime = makeRuntime(sent);

    await assert.rejects(
      sendWhatsAppMedia(
        {
          recipientIdentifier: 'chat-a@s.whatsapp.net',
          mediaType: 'image',
          source: path.join(tmpDir, 'missing.png'),
        },
        runtime
      ),
      /not found/i
    );

    await assert.rejects(
      sendWhatsAppMedia(
        {
          recipientIdentifier: 'chat-a@s.whatsapp.net',
          mediaType: 'sticker' as never,
          source: path.join(tmpDir, 'photo.png'),
        },
        runtime
      ),
      /media_type must be one of/i
    );

    assert.equal(sent.length, 0);
  });
});
