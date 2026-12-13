import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractMessageText,
  extractPhoneNumberFromJid,
  extractRealPhoneFromMessageKey,
} from '../src/whatsapp/parser.js';

describe('whatsapp/parser', () => {
  it('extracts plain conversation and extended text', () => {
    assert.equal(extractMessageText({ conversation: 'Hello world' }), 'Hello world');
    assert.equal(
      extractMessageText({ extendedTextMessage: { text: 'Quoted reply' } }),
      'Quoted reply'
    );
  });

  it('formats media, reactions, polls, and location messages', () => {
    assert.equal(
      extractMessageText({
        imageMessage: { width: 1200, height: 800, caption: 'Beach sunset' },
      }),
      '[Image (1200x800)]: "Beach sunset"'
    );

    assert.equal(
      extractMessageText({
        reactionMessage: { text: '👍', key: { id: 'MSG123' } },
      }),
      '[Reaction: 👍 on msg MSG123]'
    );

    assert.equal(
      extractMessageText({
        pollCreationMessage: {
          name: 'Dinner spot?',
          selectableOptionsCount: 1,
          options: [{ optionName: 'Ramen' }, { optionName: 'Tacos' }],
        },
      }),
      '[Poll: "Dinner spot?"] Options: 1. Ramen, 2. Tacos (Select up to 1)'
    );

    assert.equal(
      extractMessageText({ audioMessage: { seconds: 18, ptt: true } }),
      '[Voice Note (18s)]'
    );

    assert.equal(extractMessageText({ stickerMessage: {} }), '[Sticker]');

    assert.equal(
      extractMessageText({ locationMessage: { name: 'Central Station' } }),
      '[Location: Central Station]'
    );
  });

  it('handles null or empty messages gracefully', () => {
    assert.equal(extractMessageText(null), '');
    assert.equal(extractMessageText(undefined), '');
    assert.equal(extractMessageText({}), '');
  });

  it('extracts real phone numbers strictly from @s.whatsapp.net JIDs and ignores @lid', () => {
    assert.equal(extractPhoneNumberFromJid('15551234567@s.whatsapp.net'), '15551234567');
    assert.equal(extractPhoneNumberFromJid('15551234567:42@s.whatsapp.net'), '15551234567');
    assert.equal(extractPhoneNumberFromJid('999111222333@lid'), null);
    assert.equal(extractPhoneNumberFromJid('120363000111222@g.us'), null);
  });

  it('recovers real phone number from Baileys alt key fields', () => {
    assert.equal(
      extractRealPhoneFromMessageKey({
        remoteJid: '999111222333@lid',
        senderPn: '15559876543@s.whatsapp.net',
      }),
      '15559876543'
    );
    assert.equal(
      extractRealPhoneFromMessageKey({
        remoteJid: '120363000@g.us',
        participantAlt: '447700900123:2@s.whatsapp.net',
      }),
      '447700900123'
    );
  });
});
