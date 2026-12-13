import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeClosenessScore,
  detectLanguages,
  extractSampleReplies,
  extractTopEmojis,
  isTrivialMessage,
} from '../src/profiles/metrics.js';
import type { ChatMessage } from '../src/types.js';

describe('profiles/metrics', () => {
  it('filters trivial acknowledgements and reactions while keeping meaningful messages', () => {
    assert.equal(isTrivialMessage('ok'), true);
    assert.equal(isTrivialMessage('👍👍'), true);
    assert.equal(isTrivialMessage('[Reaction: ❤️ on msg 1]'), true);
    assert.equal(isTrivialMessage('[Sticker]'), true);
    assert.equal(isTrivialMessage('Let us meet at 6pm near the station'), false);
  });

  it('detects languages from message samples', () => {
    const langs = detectLanguages([
      'Hey are you going today with the team?',
      'Yeah thanks I think that would be great for tomorrow',
      'Und ich habe das auch schon mit dir besprochen, danke!',
      'Ja heute machen wir das, bitte nicht vergessen.',
    ]);
    assert.ok(langs.includes('English'));
    assert.ok(langs.includes('German'));
  });

  it('extracts top emojis and computes per-message rate', () => {
    const res = extractTopEmojis(['Great job 🔥🔥', 'See you soon 🙌', 'Awesome 🔥']);
    assert.equal(res.top[0], '🔥');
    assert.equal(res.top[1], '🙌');
    assert.equal(res.rate, 1.33);
  });

  it('selects diverse meaningful outgoing sample replies', () => {
    const msgs: ChatMessage[] = [
      { id: '1', chat_jid: 'c1', sender_jid: 'me', sender_name: 'Me', phone_number: null, text: 'ok', timestamp: 1, from_me: 1, is_read: 1 },
      { id: '2', chat_jid: 'c1', sender_jid: 'me', sender_name: 'Me', phone_number: null, text: 'Sounds good, let me check the calendar and text you back shortly!', timestamp: 2, from_me: 1, is_read: 1 },
      { id: '3', chat_jid: 'c1', sender_jid: 'me', sender_name: 'Me', phone_number: null, text: 'https://example.com', timestamp: 3, from_me: 1, is_read: 1 },
      { id: '4', chat_jid: 'c1', sender_jid: 'me', sender_name: 'Me', phone_number: null, text: 'Can we push the sync to 4pm? Finishing a deploy right now.', timestamp: 4, from_me: 1, is_read: 1 },
    ];
    const samples = extractSampleReplies(msgs, 5);
    assert.equal(samples.length, 2);
    assert.ok(samples[0].includes('calendar'));
    assert.ok(samples[1].includes('deploy'));
  });

  it('computes bounded closeness scores based on volume, recency, and balance', () => {
    const now = Date.now();
    const high = computeClosenessScore({
      total: 1000,
      mine: 490,
      theirs: 510,
      lastTs: now - 3600_000,
      isGroup: false,
      nowMs: now,
    });
    const low = computeClosenessScore({
      total: 3,
      mine: 0,
      theirs: 3,
      lastTs: now - 90 * 24 * 3600_000,
      isGroup: false,
      nowMs: now,
    });
    assert.ok(high >= 90 && high <= 100);
    assert.ok(low >= 1 && low < high);
  });
});
