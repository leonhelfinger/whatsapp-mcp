import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, saveMessage } from '../src/db/index.js';
import {
  buildOutboundMediaContent,
  inferMimeTypeFromName,
  loadOutboundMedia,
  MAX_OUTBOUND_MEDIA_BYTES,
  resolveQuotedMessage,
} from '../src/whatsapp/index.js';

describe('outbound media loading', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbound-media-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('loads a local file and infers filename and MIME type', async () => {
    const file = path.join(tmpDir, 'photo.PNG');
    const bytes = Buffer.from([137, 80, 78, 71]);
    fs.writeFileSync(file, bytes);

    const loaded = await loadOutboundMedia(file, { mediaType: 'image' });
    assert.deepEqual(loaded.buffer, bytes);
    assert.equal(loaded.fileName, 'photo.PNG');
    assert.equal(loaded.mimetype, 'image/png');
    assert.equal(loaded.size, bytes.length);

    assert.equal(inferMimeTypeFromName('clip.MP4'), 'video/mp4');
    assert.equal(inferMimeTypeFromName('no-extension'), undefined);
  });

  it('honours file_name and mimetype overrides', async () => {
    const file = path.join(tmpDir, 'blob.bin');
    fs.writeFileSync(file, Buffer.from('hello'));
    const loaded = await loadOutboundMedia(file, {
      mediaType: 'document',
      fileName: '../report.pdf',
      mimetype: 'application/pdf',
    });
    assert.equal(loaded.fileName, 'report.pdf');
    assert.equal(loaded.mimetype, 'application/pdf');
  });

  it('rejects missing paths, directories, empty files, bad protocols and oversized files', async () => {
    await assert.rejects(
      loadOutboundMedia(path.join(tmpDir, 'missing.png'), { mediaType: 'image' }),
      /not found/i
    );
    await assert.rejects(loadOutboundMedia(tmpDir, { mediaType: 'image' }), /not a file/i);
    await assert.rejects(loadOutboundMedia('', { mediaType: 'image' }), /source is required/i);
    await assert.rejects(
      loadOutboundMedia('ftp://example.com/pic.png', { mediaType: 'image' }),
      /unsupported media source/i
    );

    const empty = path.join(tmpDir, 'empty.txt');
    fs.writeFileSync(empty, '');
    await assert.rejects(loadOutboundMedia(empty, { mediaType: 'document' }), /empty/i);

    const big = path.join(tmpDir, 'big.bin');
    const fd = fs.openSync(big, 'w');
    fs.ftruncateSync(fd, MAX_OUTBOUND_MEDIA_BYTES + 1);
    fs.closeSync(fd);
    await assert.rejects(loadOutboundMedia(big, { mediaType: 'document' }), /size limit/i);
  });

  it('downloads an http URL and uses its content-type and path filename', async () => {
    const payload = Buffer.from([1, 2, 3, 4, 5]);
    const server = http.createServer((req, res) => {
      if (req.url === '/pic.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': payload.length });
        res.end(payload);
      } else if (req.url === '/raw') {
        res.writeHead(200, { 'content-type': 'image/webp; charset=binary' });
        res.end(payload);
      } else {
        res.writeHead(404);
        res.end('not here');
      }
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const loaded = await loadOutboundMedia(`${base}/pic.png`, { mediaType: 'image' });
      assert.deepEqual(loaded.buffer, payload);
      assert.equal(loaded.fileName, 'pic.png');
      assert.equal(loaded.mimetype, 'image/png');

      const fromHeader = await loadOutboundMedia(`${base}/raw`, { mediaType: 'image' });
      assert.equal(fromHeader.mimetype, 'image/webp');
      assert.equal(fromHeader.fileName, 'raw');

      await assert.rejects(loadOutboundMedia(`${base}/missing`, { mediaType: 'image' }), /HTTP 404/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('builds the right Baileys content shape for each media type', () => {
    const buffer = Buffer.from('abc');
    const image = buildOutboundMediaContent({
      mediaType: 'image',
      buffer,
      mimetype: 'image/jpeg',
      caption: 'Hi',
    }) as unknown as Record<string, unknown>;
    assert.equal(image.image, buffer);
    assert.equal(image.caption, 'Hi');

    const audio = buildOutboundMediaContent({
      mediaType: 'audio',
      buffer,
      mimetype: 'audio/ogg',
      ptt: true,
    }) as unknown as Record<string, unknown>;
    assert.equal(audio.audio, buffer);
    assert.equal(audio.ptt, true);

    const document = buildOutboundMediaContent({
      mediaType: 'document',
      buffer,
      mimetype: 'application/pdf',
      fileName: 'notes.pdf',
      caption: 'Here',
    }) as unknown as Record<string, unknown>;
    assert.equal(document.document, buffer);
    assert.equal(document.fileName, 'notes.pdf');
    assert.equal(document.caption, 'Here');
  });
});

describe('quoted reply resolution', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-quoted-reply-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();

    const add = (id: string, account: string, chat: string, text: string, raw?: string | null) => {
      saveMessage({
        id,
        account_id: account,
        chat_jid: chat,
        sender_jid: chat,
        sender_name: 'Nina Berger',
        phone_number: null,
        text,
        timestamp: Date.now(),
        from_me: 0,
        is_read: 1,
        raw_json:
          raw === undefined
            ? JSON.stringify({
                key: { remoteJid: chat, fromMe: false, id },
                message: { conversation: text },
              })
            : raw,
      });
    };

    add('q-shared', 'default', 'chat-a@s.whatsapp.net', 'default copy');
    add('q-shared', 'work', 'chat-w@s.whatsapp.net', 'work copy');
    add('q-other-chat', 'default', 'chat-b@s.whatsapp.net', 'other chat');
    add('q-bad-raw', 'default', 'chat-a@s.whatsapp.net', 'bad raw', 'not json');
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('resolves the same message id by account and same chat', () => {
    const fromDefault = resolveQuotedMessage('default', 'chat-a@s.whatsapp.net', 'q-shared');
    assert.equal((fromDefault.message as { conversation?: string }).conversation, 'default copy');

    const fromWork = resolveQuotedMessage('work', 'chat-w@s.whatsapp.net', 'q-shared');
    assert.equal((fromWork.message as { conversation?: string }).conversation, 'work copy');
  });

  it('rejects a message from another chat, another account, a missing id or bad raw payload', () => {
    assert.throws(
      () => resolveQuotedMessage('default', 'chat-b@s.whatsapp.net', 'q-shared'),
      /different chat/i
    );
    assert.throws(
      () => resolveQuotedMessage('work', 'chat-w@s.whatsapp.net', 'q-other-chat'),
      /not found/i
    );
    assert.throws(
      () => resolveQuotedMessage('default', 'chat-a@s.whatsapp.net', 'missing'),
      /not found/i
    );
    assert.throws(
      () => resolveQuotedMessage('default', 'chat-a@s.whatsapp.net', 'q-bad-raw'),
      /invalid stored raw payload/i
    );
  });
});
