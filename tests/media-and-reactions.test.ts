import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ContentBlock } from '@modelcontextprotocol/sdk/types.js';
import {
  buildViewMediaContent,
  isProbablyTextBuffer,
  isTextDocument,
  type ViewMediaInput,
} from '../src/mcp/media.js';
import { buildReactionKey, normalizeReactionEmoji } from '../src/whatsapp/reaction.js';

describe('whatsapp/reaction key', () => {
  it('builds a direct-chat key without a participant', () => {
    const key = buildReactionKey({
      id: 'M1',
      chat_jid: '15550001111@s.whatsapp.net',
      sender_jid: '15550001111@s.whatsapp.net',
      from_me: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: '15550001111@s.whatsapp.net', fromMe: false, id: 'M1' },
      }),
    });

    assert.equal(key.remoteJid, '15550001111@s.whatsapp.net');
    assert.equal(key.id, 'M1');
    assert.equal(key.fromMe, false);
    assert.equal(key.participant, undefined);
  });

  it('keeps the raw group participant and LID addressing fields', () => {
    const rawKey = {
      remoteJid: '120363000@g.us',
      fromMe: false,
      id: 'M2',
      participant: 'alice@lid',
      participantAlt: '15551234567@s.whatsapp.net',
      remoteJidAlt: '120363000@g.us',
    };
    const key = buildReactionKey({
      id: 'M2',
      chat_jid: '120363000@g.us',
      sender_jid: 'alice@s.whatsapp.net',
      from_me: 0,
      raw_json: JSON.stringify({ key: rawKey }),
    });

    assert.deepEqual(key, rawKey);
  });

  it('falls back to the SQL columns for a missing or malformed raw payload', () => {
    for (const raw of [null, 'not-json', JSON.stringify({})]) {
      const groupKey = buildReactionKey({
        id: 'M3',
        chat_jid: '120363000@g.us',
        sender_jid: 'bob@s.whatsapp.net',
        from_me: 1,
        raw_json: raw,
      });

      assert.equal(groupKey.remoteJid, '120363000@g.us');
      assert.equal(groupKey.id, 'M3');
      assert.equal(groupKey.fromMe, true);
      assert.equal(groupKey.participant, 'bob@s.whatsapp.net');
    }
  });

  it('prefers the raw fromMe flag when it exists', () => {
    const key = buildReactionKey({
      id: 'M4',
      chat_jid: '15550001111@s.whatsapp.net',
      sender_jid: 'me@s.whatsapp.net',
      from_me: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: '15550001111@s.whatsapp.net', fromMe: true, id: 'M4' },
      }),
    });

    assert.equal(key.fromMe, true);
  });
});

describe('normalizeReactionEmoji', () => {
  it('accepts one emoji and returns an empty string for removal', () => {
    assert.equal(normalizeReactionEmoji(''), '');
    assert.equal(normalizeReactionEmoji('   '), '');
    assert.equal(normalizeReactionEmoji('👍'), '👍');
    assert.equal(normalizeReactionEmoji('  ❤️  '), '❤️');
    assert.equal(normalizeReactionEmoji('👨‍👩‍👧‍👦'), '👨‍👩‍👧‍👦');
  });

  it('rejects more than one emoji or a word', () => {
    assert.throws(() => normalizeReactionEmoji('👍👍'));
    assert.throws(() => normalizeReactionEmoji('hello'));
    assert.throws(() => normalizeReactionEmoji('a b'));
  });
});

const baseInput: ViewMediaInput = {
  messageId: 'M1',
  mediaType: 'image',
  mimetype: 'image/jpeg',
  fileName: 'photo.jpg',
  fileSize: 4,
  filePath: '/data/media/M1.jpg',
  mediaUrl: 'https://example.test/media/M1',
};

function blockOfType<T extends ContentBlock['type']>(
  blocks: ContentBlock[],
  type: T
): Extract<ContentBlock, { type: T }> {
  const block = blocks.find((candidate) => candidate.type === type);
  assert.ok(block, `expected a ${type} content block`);
  return block as Extract<ContentBlock, { type: T }>;
}

describe('mcp/media content blocks', () => {
  it('returns images as an inline image block plus a resource link', () => {
    const bytes = Buffer.from([1, 2, 3, 4]);
    const blocks = buildViewMediaContent(baseInput, bytes);

    assert.equal(blocks[0].type, 'text');
    const image = blockOfType(blocks, 'image');
    assert.equal(image.data, bytes.toString('base64'));
    assert.equal(image.mimeType, 'image/jpeg');
    const link = blockOfType(blocks, 'resource_link');
    assert.equal(link.uri, baseInput.mediaUrl);
    assert.equal(link.size, 4);
  });

  it('returns audio as an inline audio block (MP3 when converted)', () => {
    const bytes = Buffer.from('mp3-bytes');
    const blocks = buildViewMediaContent(
      {
        ...baseInput,
        mediaType: 'audio',
        mimetype: 'audio/mpeg',
        fileName: 'M1.mp3',
        fileSize: bytes.length,
        convertedToMp3: true,
      },
      bytes
    );

    const audio = blockOfType(blocks, 'audio');
    assert.equal(audio.mimeType, 'audio/mpeg');
    assert.equal(audio.data, bytes.toString('base64'));
  });

  it('embeds the whole video as a resource blob and links the full file', () => {
    const bytes = Buffer.alloc(1024, 7);
    const blocks = buildViewMediaContent(
      {
        ...baseInput,
        mediaType: 'video',
        mimetype: 'video/mp4',
        fileName: 'M1.mp4',
        fileSize: bytes.length,
      },
      bytes
    );

    const resource = blockOfType(blocks, 'resource');
    assert.ok('blob' in resource.resource);
    assert.equal(resource.resource.mimeType, 'video/mp4');
    assert.equal(resource.resource.blob, bytes.toString('base64'));
    assert.equal(blockOfType(blocks, 'resource_link').size, bytes.length);
  });

  it('embeds the whole PDF as a resource blob rather than extracting text', () => {
    const bytes = Buffer.from('%PDF-1.7\n full pdf bytes');
    const blocks = buildViewMediaContent(
      {
        ...baseInput,
        mediaType: 'document',
        mimetype: 'application/pdf',
        fileName: 'report.pdf',
        fileSize: bytes.length,
      },
      bytes
    );

    const resource = blockOfType(blocks, 'resource');
    assert.ok('blob' in resource.resource);
    assert.equal(resource.resource.mimeType, 'application/pdf');
    assert.equal(resource.resource.blob, bytes.toString('base64'));
  });

  it('returns text documents in full without a length cap', () => {
    const text = 'line of a text document\n'.repeat(5000); // ~125k characters
    const bytes = Buffer.from(text, 'utf8');
    const blocks = buildViewMediaContent(
      {
        ...baseInput,
        mediaType: 'document',
        mimetype: 'text/plain',
        fileName: 'notes.txt',
        fileSize: bytes.length,
      },
      bytes
    );

    const textBlocks = blocks.filter((block) => block.type === 'text');
    assert.equal(textBlocks.length, 2);
    assert.equal((textBlocks[1] as { type: 'text'; text: string }).text, text);
    assert.equal(textBlocks[1].type === 'text' && textBlocks[1].text.length, text.length);
  });

  it('detects text-like documents by mime type or extension', () => {
    assert.equal(isTextDocument('text/plain', 'anything'), true);
    assert.equal(isTextDocument('application/json', null), true);
    assert.equal(isTextDocument('application/octet-stream', 'notes.md'), true);
    assert.equal(isTextDocument('application/octet-stream', 'data.csv'), true);
    assert.equal(isTextDocument('application/pdf', 'report.pdf'), false);
    assert.equal(isTextDocument('image/jpeg', 'photo.jpg'), false);
    assert.equal(isTextDocument('application/octet-stream', 'archive.zip'), false);
  });

  it('does not dump binary data as text', () => {
    assert.equal(isProbablyTextBuffer(Buffer.from('hello world')), true);
    assert.equal(isProbablyTextBuffer(Buffer.from([0x68, 0x00, 0x69])), false);
  });
});
