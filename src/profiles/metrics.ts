import type { ChatMessage } from '../types.js';

const TRIVIAL_REGEX =
  /^(ok|okay|k|kk|yes|no|yeah|yep|nope|ja|nein|jo|passt|gut|nice|cool|lol|haha|hahaha|thx|thanks|danke|bitte|np|sure|alright|bet|true|same|idk|omg|wtf|brb|gn|gm|\.|!|\?)+$/i;
const EMOJI_REGEX = /\p{Extended_Pictographic}/gu;

export function isTrivialMessage(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('[Reaction:') || trimmed.startsWith('[Removed reaction')) return true;
  if (trimmed.startsWith('[Sticker]')) return true;
  const withoutEmojis = trimmed.replace(EMOJI_REGEX, '').replace(/\s+/g, '').trim();
  if (withoutEmojis.length === 0) return true;
  if (TRIVIAL_REGEX.test(trimmed)) return true;
  return false;
}

export function detectLanguages(texts: string[]): string[] {
  const combined = texts.join(' ').toLowerCase();
  if (!combined.trim()) return [];

  const langs: string[] = [];
  const germanHits = (
    combined.match(
      /\b(und|nicht|ich|ist|das|mit|auf|für|aber|auch|schon|noch|kann|wir|ihr|oder|wenn|weil|halt|mal|gern|danke|bitte|servus|oida|passt|eh|fix|schau|machen|heute|morgen)\b/g
    ) || []
  ).length;
  const englishHits = (
    combined.match(
      /\b(the|and|that|with|for|you|this|have|are|not|but|what|just|like|going|know|think|would|yeah|bro|bet|thanks|please|today|tomorrow)\b/g
    ) || []
  ).length;
  const indonesianHits = (
    combined.match(/\b(tidak|bisa|sama|sudah|belum|terima kasih|makasih|iya|yang|dari|mau)\b/g) || []
  ).length;
  const spanishHits = (
    combined.match(/\b(que|para|con|por|como|pero|todo|bien|gracias|hola|vamos|estoy)\b/g) || []
  ).length;
  const frenchHits = (
    combined.match(/\b(avec|pour|dans|mais|bonjour|merci|oui|nous|vous|est|pas|bien)\b/g) || []
  ).length;

  if (germanHits >= 3) langs.push('German');
  if (englishHits >= 3) langs.push('English');
  if (indonesianHits >= 3) langs.push('Indonesian');
  if (spanishHits >= 3) langs.push('Spanish');
  if (frenchHits >= 3) langs.push('French');

  return langs;
}

export function extractTopEmojis(
  texts: string[],
  limit: number = 5
): { top: string[]; rate: number } {
  const counts = new Map<string, number>();
  let totalEmojis = 0;
  for (const t of texts) {
    const matches = t.match(EMOJI_REGEX) || [];
    totalEmojis += matches.length;
    for (const e of matches) {
      counts.set(e, (counts.get(e) || 0) + 1);
    }
  }
  const top = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([e]) => e);
  const rate = texts.length > 0 ? Number((totalEmojis / texts.length).toFixed(2)) : 0;
  return { top, rate };
}

export function extractSampleReplies(myMessages: ChatMessage[], limit: number = 5): string[] {
  const candidates = myMessages
    .map((m) => (m.text || '').trim())
    .filter(
      (t) =>
        t.length >= 14 &&
        t.length <= 220 &&
        !t.startsWith('[') &&
        !t.startsWith('http://') &&
        !t.startsWith('https://') &&
        !isTrivialMessage(t)
    );

  const unique = Array.from(new Set(candidates));
  if (unique.length <= limit) return unique;

  const picked: string[] = [];
  const step = Math.max(1, Math.floor(unique.length / limit));
  for (let i = 0; i < unique.length && picked.length < limit; i += step) {
    picked.push(unique[i]);
  }
  return picked;
}

export function computeClosenessScore(params: {
  total: number;
  mine: number;
  theirs: number;
  lastTs: number | null;
  isGroup: boolean;
  nowMs?: number;
}): number {
  const { total, mine, theirs, lastTs, isGroup, nowMs = Date.now() } = params;
  const volumeScore = Math.min(40, Math.round(Math.log10(total + 1) * 16));
  let recencyScore = 3;
  if (lastTs) {
    const daysAgo = (nowMs - lastTs) / (1000 * 60 * 60 * 24);
    if (daysAgo <= 2) recencyScore = 35;
    else if (daysAgo <= 7) recencyScore = 28;
    else if (daysAgo <= 14) recencyScore = 22;
    else if (daysAgo <= 30) recencyScore = 15;
    else if (daysAgo <= 60) recencyScore = 8;
  }
  const maxSide = Math.max(1, mine, theirs);
  const minSide = Math.min(mine, theirs);
  const balanceScore = isGroup
    ? Math.min(25, Math.round((mine / Math.max(1, total)) * 80))
    : Math.round((minSide / maxSide) * 25);
  return Math.min(100, Math.max(1, volumeScore + recencyScore + balanceScore));
}

export interface ReplySignalRow {
  timestamp: number;
  from_me: number | boolean;
  text?: string | null;
}

export interface OpenCommitment {
  title: string;
  detail: string;
  due_label: string;
}

export interface ReplySignals {
  avg_reply_minutes: number | null;
  open_commitment: OpenCommitment | null;
}

function formatCommitmentTitle(text: string): string {
  const source = text.replace(/[’]/g, "'").replace(/\s+/g, ' ').trim();
  const english = source.match(/(?:i'll|i will|i'm going to|i am going to)\s+(.*)$/i);
  if (english) {
    let rest = english[1].replace(/^(?:send|bring|check|share|prepare|finish|call)\s+/i, '');
    rest = rest.replace(/^(?:the|a|an|my|our)\s+/i, '');
    rest = rest.split(/\b(?:tomorrow|today|before|by|on|at|to|for|whenever|as soon|this)\b/i)[0].trim();
    if (rest.length > 2) return rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  const german = source.match(/(?:ich\s+(?:bringe|schicke|schick|sende|mache|hole|besorge|melde)|bring\s+ich|schick\s+ich)\s+(.*)$/i);
  if (german) {
    let rest = german[1].replace(/\b(?:mit|morgen|heute|am|bis|zum|zur|vor|nach)\b.*$/i, '').trim();
    rest = rest.replace(/^(?:den|die|das|dem|der|ein|eine|einen)\s+/i, '').trim();
    if (rest.length > 2) return rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  return source.length > 46 ? source.slice(0, 45).trimEnd() + '…' : source;
}

function commitmentDueLabel(text: string): string {
  const lower = text.toLowerCase();
  if (/\btomorrow\b|\bmorgen\b/.test(lower)) return 'Due tomorrow';
  if (/\btoday\b|\bheute\b/.test(lower)) return 'Due today';
  const days: Array<[RegExp, string]> = [
    [/\b(?:monday|montag)\b/, 'Due Mon'],
    [/\b(?:tuesday|dienstag)\b/, 'Due Tue'],
    [/\b(?:wednesday|mittwoch)\b/, 'Due Wed'],
    [/\b(?:thursday|donnerstag)\b/, 'Due Thu'],
    [/\b(?:friday|freitag)\b/, 'Due Fri'],
    [/\b(?:saturday|samstag)\b/, 'Due Sat'],
    [/\b(?:sunday|sonntag)\b/, 'Due Sun'],
    [/\bbefore lunch\b|\bvor dem mittagessen\b/, 'Due midday'],
  ];
  for (const [pattern, label] of days) if (pattern.test(lower)) return label;
  return 'Open';
}

export function computeReplySignals(rows: ReplySignalRow[]): ReplySignals {
  const sorted = [...rows].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  let pendingIncoming: number | null = null;
  let totalGap = 0;
  let replyCount = 0;
  let openCommitment: OpenCommitment | null = null;

  for (const row of sorted) {
    const ts = Number(row.timestamp);
    const fromMe = Boolean(Number(row.from_me));
    const text = String(row.text || '').trim();
    if (!fromMe) {
      pendingIncoming = ts;
      continue;
    }
    if (pendingIncoming !== null) {
      const gap = ts - pendingIncoming;
      if (gap >= 0 && gap <= 7 * 24 * 60 * 60 * 1000) {
        totalGap += gap;
        replyCount += 1;
      }
      pendingIncoming = null;
    }
    if (text.length >= 12 && text.length <= 180 && !text.endsWith('?') && !/^https?:\/\//i.test(text)) {
      if (/\b(?:i'll|i will|i'm going to|i am going to|ich bringe|ich schicke|ich schick|ich sende|ich mache|ich hole|ich besorge|bring ich|schick ich)\b/i.test(text)) {
        openCommitment = {
          title: formatCommitmentTitle(text),
          detail: text,
          due_label: commitmentDueLabel(text),
        };
      }
    }
  }

  return {
    avg_reply_minutes: replyCount > 0 ? Math.max(1, Math.round(totalGap / replyCount / 60000)) : null,
    open_commitment: openCommitment,
  };
}
