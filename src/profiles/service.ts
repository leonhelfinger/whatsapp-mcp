import { EventEmitter } from 'node:events';
import {
  getDatabase,
  findChat,
  normalizePhoneNumber,
  collectKnownOwnerNames,
} from '../db/index.js';
import {
  CORE_PROFILE_LABELS,
  type ChatMessage,
  type ContactProfile,
  type CompactProfileSummary,
  type MessageRow,
  type ProfileRow,
  type ProfileStyleMetrics,
  type SharedDetailItem,
  type WhatsAppStatus,
} from '../types.js';
import {
  computeClosenessScore,
  computeReplySignals,
  detectLanguages,
  extractSampleReplies,
  extractTopEmojis,
  isTrivialMessage,
} from './metrics.js';

import { logger } from '../logger.js';
export const profileEvents = new EventEmitter();
profileEvents.setMaxListeners(100);

export function emitLiveMessageEvent(msg: ChatMessage): void {
  const raw = msg.raw_json || '';
  const hasMedia = /"(imageMessage|videoMessage|audioMessage|documentMessage|stickerMessage)"/.test(
    raw
  );
  profileEvents.emit('message', {
    id: msg.id,
    account_id: msg.account_id || 'default',
    chat_jid: msg.chat_jid,
    sender_jid: msg.sender_jid,
    sender_name: msg.sender_name,
    text: msg.text,
    timestamp: msg.timestamp,
    from_me: Boolean(msg.from_me),
    is_group: msg.chat_jid.endsWith('@g.us'),
    has_media: hasMedia,
  });
}

export function emitAccountUpdatedEvent(status: WhatsAppStatus): void {
  profileEvents.emit('account_updated', status);
}

const DEBOUNCE_MS = 5 * 60 * 1000;
const pendingTimers = new Map<string, NodeJS.Timeout>();
const pendingMessageCounts = new Map<string, number>();
const pendingNewestMessageTimestamps = new Map<string, number>();

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isOwnerDisplayName(name?: string | null): boolean {
  if (!name) return false;
  return collectKnownOwnerNames().has(name.trim().toLowerCase());
}

function rowToProfile(row: ProfileRow): ContactProfile {
  return {
    account_id: row.account_id || 'default',
    jid: row.jid,
    display_name: row.display_name && !isOwnerDisplayName(row.display_name) ? row.display_name : null,
    phone_number: row.phone_number || null,
    is_group: Boolean(row.is_group),
    core_labels: safeJsonParse<string[]>(row.core_labels, []),
    custom_tags: safeJsonParse<string[]>(row.custom_tags, []),
    pinned_labels: safeJsonParse<string[]>(row.pinned_labels, []),
    relationship: row.relationship || null,
    bio_and_facts: row.bio_and_facts || null,
    communication_style: row.communication_style || null,
    preferred_languages: row.preferred_languages || null,
    ongoing_topics: safeJsonParse<string[]>(row.ongoing_topics, []),
    writing_guidelines: row.writing_guidelines || null,
    pinned_notes: row.pinned_notes || null,
    sample_replies: safeJsonParse<string[]>(row.sample_replies, []),
    group_context: row.group_context || null,
    shared_details: safeJsonParse<SharedDetailItem[]>(row.shared_details, []),
    style_metrics: safeJsonParse<ProfileStyleMetrics | null>(row.style_metrics, null),
    is_hidden: Boolean(row.is_hidden),
    merged_jids: safeJsonParse<string[]>(row.merged_jids, []),
    last_analyzed_msg_ts: Number(row.last_analyzed_msg_ts) || 0,
    pending_new_messages: Number(row.pending_new_messages) || 0,
    needs_ai_refresh: Boolean(row.needs_ai_refresh),
    created_at: Number(row.created_at) || Date.now(),
    updated_at: Number(row.updated_at) || Date.now(),
    last_ai_updated_at: row.last_ai_updated_at ? Number(row.last_ai_updated_at) : null,
  };
}

export function toCompactSummary(profile: ContactProfile | null): CompactProfileSummary | null {
  if (!profile) return null;
  const allLabels = Array.from(
    new Set([...profile.pinned_labels, ...profile.core_labels, ...profile.custom_tags])
  );
  return {
    jid: profile.jid,
    display_name: profile.display_name,
    is_group: profile.is_group,
    labels: allLabels,
    relationship: profile.relationship,
    preferred_languages: profile.preferred_languages,
    communication_style: profile.communication_style,
    writing_guidelines: profile.writing_guidelines,
    pinned_notes: profile.pinned_notes,
    ongoing_topics: profile.ongoing_topics.slice(0, 5),
    needs_ai_refresh: profile.needs_ai_refresh,
  };
}

export function getProfileByJid(jid: string, accountId?: string): ContactProfile | null {
  const db = getDatabase();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const row = (
    useFilter
      ? db
          .prepare('SELECT * FROM contact_profiles WHERE jid = ? AND account_id = ?')
          .get(jid, accountId)
      : db
          .prepare('SELECT * FROM contact_profiles WHERE jid = ? ORDER BY updated_at DESC LIMIT 1')
          .get(jid)
  ) as ProfileRow | undefined;

  if (row) return rowToProfile(row);

  const mergedRow = (
    useFilter
      ? db
          .prepare('SELECT * FROM contact_profiles WHERE account_id = ? AND merged_jids LIKE ? LIMIT 1')
          .get(accountId, `%"${jid}"%`)
      : db.prepare('SELECT * FROM contact_profiles WHERE merged_jids LIKE ? LIMIT 1').get(`%"${jid}"%`)
  ) as ProfileRow | undefined;

  return mergedRow ? rowToProfile(mergedRow) : null;
}

function getAllJidsForProfile(profileOrJid: ContactProfile | string, accountId?: string): string[] {
  if (typeof profileOrJid === 'string') {
    const p = getProfileByJid(profileOrJid, accountId);
    if (!p) return [profileOrJid];
    return Array.from(new Set([p.jid, ...(p.merged_jids || [])]));
  }
  return Array.from(new Set([profileOrJid.jid, ...(profileOrJid.merged_jids || [])]));
}

function getReplySignalsForJids(accountId: string, jids: string[]) {
  const db = getDatabase();
  const placeholders = jids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT timestamp, from_me, text FROM messages WHERE account_id = ? AND chat_jid IN (${placeholders}) ORDER BY timestamp ASC`
    )
    .all(accountId, ...jids) as Array<{ timestamp: number; from_me: number; text: string | null }>;
  return computeReplySignals(rows);
}

export function enrichProfileForUi(
  profile: ContactProfile,
  includeMonthlyActivity = false
): ContactProfile {
  const db = getDatabase();
  const accountId = profile.account_id || 'default';
  const jids = getAllJidsForProfile(profile, accountId);
  const placeholders = jids.map(() => '?').join(',');

  const latestRow = db
    .prepare(
      `SELECT text, timestamp, from_me, sender_name FROM messages WHERE account_id = ? AND chat_jid IN (${placeholders}) ORDER BY timestamp DESC, rowid DESC LIMIT 1`
    )
    .get(accountId, ...jids) as
    | { text: string; timestamp: number; from_me: number; sender_name: string | null }
    | undefined;

  const countsRow = db
    .prepare(
      `SELECT COUNT(*) as total, SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) as mine, SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) as theirs FROM messages WHERE account_id = ? AND chat_jid IN (${placeholders})`
    )
    .get(accountId, ...jids) as { total: number; mine: number | null; theirs: number | null };

  const total = Number(countsRow?.total) || 0;
  const mine = Number(countsRow?.mine) || 0;
  const theirs = Number(countsRow?.theirs) || 0;
  const lastTs = latestRow?.timestamp
    ? Number(latestRow.timestamp)
    : profile.last_analyzed_msg_ts || null;

  const closenessScore = computeClosenessScore({
    total,
    mine,
    theirs,
    lastTs,
    isGroup: profile.is_group,
  });

  let monthlyActivity: Array<{ label: string; mine: number; theirs: number }> | undefined;
  if (includeMonthlyActivity) {
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const now = new Date();
    const buckets: Array<{ key: string; label: string; mine: number; theirs: number }> = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      buckets.push({ key, label: monthNames[d.getMonth()], mine: 0, theirs: 0 });
    }
    const oldestBucketDate = new Date(now.getFullYear(), now.getMonth() - 5, 1).getTime();
    const msgTimestamps = db
      .prepare(
        `SELECT timestamp, from_me FROM messages WHERE account_id = ? AND chat_jid IN (${placeholders}) AND timestamp >= ?`
      )
      .all(accountId, ...jids, oldestBucketDate) as Array<{ timestamp: number; from_me: number }>;

    const bucketMap = new Map(buckets.map((b) => [b.key, b]));
    for (const m of msgTimestamps) {
      const d = new Date(Number(m.timestamp));
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const b = bucketMap.get(key);
      if (b) {
        if (m.from_me) b.mine++;
        else b.theirs++;
      }
    }
    monthlyActivity = buckets.map(({ label, mine: mCount, theirs: tCount }) => ({
      label,
      mine: mCount,
      theirs: tCount,
    }));
  }

  let preview: string | null = latestRow?.text ? String(latestRow.text) : null;
  if (preview && latestRow?.from_me) {
    preview = `You: ${preview}`;
  } else if (preview && profile.is_group && latestRow?.sender_name) {
    preview = `${latestRow.sender_name}: ${preview}`;
  }
  const replySignals = getReplySignalsForJids(accountId, jids);

  return {
    ...profile,
    closeness_score: closenessScore,
    last_message_preview: preview,
    last_active_time: lastTs,
    last_message_from_me: latestRow ? Boolean(latestRow.from_me) : null,
    avg_reply_minutes: replySignals.avg_reply_minutes,
    open_commitment: replySignals.open_commitment,
    ...(monthlyActivity ? { monthly_activity: monthlyActivity } : {}),
  };
}

interface ProfileAggregateRow {
  account_id: string;
  chat_jid: string;
  total: number;
  mine: number | null;
  theirs: number | null;
}

interface ProfileLatestRow {
  account_id: string;
  chat_jid: string;
  rowid: number;
  text: string | null;
  timestamp: number;
  from_me: number;
  sender_name: string | null;
}

/**
 * Batched equivalent of enrichProfileForUi(profile, false), kept for list views
 * where monthly activity is not needed. A grouped aggregate computes message
 * counts per chat, and an index-backed latest-message lookup supplies previews.
 * This avoids the full-table window sort that made the CRM profile list block
 * the event loop for seconds as the message table grew.
 */
export function enrichProfilesForUi(profiles: ContactProfile[]): ContactProfile[] {
  if (profiles.length === 0) return [];
  const db = getDatabase();
  const accountIds = Array.from(new Set(profiles.map((p) => p.account_id || 'default')));
  const accountPlaceholders = accountIds.map(() => '?').join(',');

  const aggregateRows = db
    .prepare(`
      SELECT
        account_id,
        chat_jid,
        COUNT(*) AS total,
        SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) AS mine,
        SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) AS theirs
      FROM messages
      WHERE account_id IN (${accountPlaceholders})
      GROUP BY account_id, chat_jid
    `)
    .all(...accountIds) as ProfileAggregateRow[];

  const latestRows = db
    .prepare(`
      SELECT m.account_id, m.chat_jid, m.rowid AS rowid, m.text, m.timestamp, m.from_me, m.sender_name
      FROM (
        SELECT DISTINCT account_id, chat_jid
        FROM messages
        WHERE account_id IN (${accountPlaceholders})
      ) AS c
      JOIN messages AS m ON m.rowid = (
        SELECT m2.rowid
        FROM messages AS m2
        WHERE m2.account_id = c.account_id AND m2.chat_jid = c.chat_jid
        ORDER BY m2.timestamp DESC, m2.rowid DESC
        LIMIT 1
      )
    `)
    .all(...accountIds) as ProfileLatestRow[];

  const aggregates = new Map<string, { total: number; mine: number; theirs: number }>();
  for (const row of aggregateRows) {
    aggregates.set(`${row.account_id}\u0000${row.chat_jid}`, {
      total: Number(row.total) || 0,
      mine: Number(row.mine) || 0,
      theirs: Number(row.theirs) || 0,
    });
  }
  const latestByChat = new Map<string, ProfileLatestRow>();
  for (const row of latestRows) {
    latestByChat.set(`${row.account_id}\u0000${row.chat_jid}`, row);
  }

  return profiles.map((profile) => {
    const accountId = profile.account_id || 'default';
    const jids = getAllJidsForProfile(profile, accountId);
    let total = 0;
    let mine = 0;
    let theirs = 0;
    let latest: ProfileLatestRow | undefined;
    for (const jid of jids) {
      const key = `${accountId}\u0000${jid}`;
      const aggregate = aggregates.get(key);
      if (aggregate) {
        total += aggregate.total;
        mine += aggregate.mine;
        theirs += aggregate.theirs;
      }
      const row = latestByChat.get(key);
      if (
        row &&
        (!latest ||
          Number(row.timestamp) > Number(latest.timestamp) ||
          (Number(row.timestamp) === Number(latest.timestamp) &&
            Number(row.rowid) > Number(latest.rowid)))
      ) {
        latest = row;
      }
    }
    const lastTs = latest?.timestamp ? Number(latest.timestamp) : profile.last_analyzed_msg_ts || null;
    const closenessScore = computeClosenessScore({
      total,
      mine,
      theirs,
      lastTs,
      isGroup: profile.is_group,
    });

    let preview: string | null = latest?.text ? String(latest.text) : null;
    if (preview && latest?.from_me) {
      preview = `You: ${preview}`;
    } else if (preview && profile.is_group && latest?.sender_name) {
      preview = `${latest.sender_name}: ${preview}`;
    }
    const replySignals =
      total > 0 ? getReplySignalsForJids(accountId, jids) : { avg_reply_minutes: null, open_commitment: null };

    return {
      ...profile,
      closeness_score: closenessScore,
      last_message_preview: preview,
      last_active_time: lastTs,
      last_message_from_me: latest ? Boolean(latest.from_me) : null,
      avg_reply_minutes: replySignals.avg_reply_minutes,
      open_commitment: replySignals.open_commitment,
    };
  });
}

export function resolveAndGetProfile(identifier: string, accountId?: string): ContactProfile | null {
  const trimmed = (identifier || '').trim();
  if (!trimmed) return null;

  const direct = getProfileByJid(trimmed, accountId);
  if (direct) return direct;

  const chat = findChat(trimmed, accountId);
  if (chat) {
    const byChat = getProfileByJid(chat.jid, accountId || chat.account_id);
    if (byChat) return byChat;
  }

  const db = getDatabase();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const byName = (
    useFilter
      ? db
          .prepare(
            'SELECT * FROM contact_profiles WHERE account_id = ? AND (LOWER(display_name) LIKE LOWER(?) OR phone_number LIKE ?) ORDER BY updated_at DESC LIMIT 1'
          )
          .get(accountId, `%${trimmed}%`, `%${trimmed.replace(/\D/g, '') || trimmed}%`)
      : db
          .prepare(
            'SELECT * FROM contact_profiles WHERE LOWER(display_name) LIKE LOWER(?) OR phone_number LIKE ? ORDER BY updated_at DESC LIMIT 1'
          )
          .get(`%${trimmed}%`, `%${trimmed.replace(/\D/g, '') || trimmed}%`)
  ) as ProfileRow | undefined;

  if (byName) return rowToProfile(byName);

  const { jid } = normalizePhoneNumber(trimmed, accountId);
  return getProfileByJid(jid, accountId);
}

export function listProfiles(options?: {
  account_id?: string;
  label?: string;
  query?: string;
  is_group?: boolean;
  needs_ai_refresh?: boolean;
  include_hidden?: boolean;
  only_hidden?: boolean;
  limit?: number;
}): ContactProfile[] {
  const db = getDatabase();
  const limit = Math.min(Math.max(1, options?.limit || 100), 500);
  const useAcctFilter = Boolean(options?.account_id && options.account_id !== 'all');
  const rows = (
    useAcctFilter
      ? db
          .prepare('SELECT * FROM contact_profiles WHERE account_id = ? ORDER BY updated_at DESC')
          .all(options!.account_id)
      : db.prepare('SELECT * FROM contact_profiles ORDER BY updated_at DESC').all()
  ) as ProfileRow[];

  let profiles = rows.map(rowToProfile);

  if (options?.only_hidden) {
    profiles = profiles.filter((p) => p.is_hidden);
  } else if (!options?.include_hidden) {
    profiles = profiles.filter((p) => !p.is_hidden);
  }

  if (options?.is_group !== undefined) {
    profiles = profiles.filter((p) => p.is_group === options.is_group);
  }

  if (options?.needs_ai_refresh !== undefined) {
    profiles = profiles.filter((p) => p.needs_ai_refresh === options.needs_ai_refresh);
  }

  if (options?.label) {
    const target = options.label.trim().toLowerCase();
    profiles = profiles.filter((p) => {
      const all = [...p.pinned_labels, ...p.core_labels, ...p.custom_tags];
      return all.some((l) => l.toLowerCase() === target || l.toLowerCase().includes(target));
    });
  }

  if (options?.query) {
    const q = options.query.trim().toLowerCase();
    profiles = profiles.filter((p) => {
      const haystack = [
        p.display_name || '',
        p.jid,
        p.phone_number || '',
        p.relationship || '',
        p.bio_and_facts || '',
        p.communication_style || '',
        p.preferred_languages || '',
        p.pinned_notes || '',
        ...p.core_labels,
        ...p.custom_tags,
        ...p.pinned_labels,
        ...p.ongoing_topics,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }

  const enriched = enrichProfilesForUi(profiles);
  enriched.sort((a, b) => (b.last_active_time || 0) - (a.last_active_time || 0));
  return enriched.slice(0, limit);
}

export interface UpdateProfileInput {
  account_id?: string;
  jid: string;
  display_name?: string | null;
  phone_number?: string | null;
  is_group?: boolean;
  core_labels?: string[];
  custom_tags?: string[];
  pinned_labels?: string[];
  relationship?: string | null;
  bio_and_facts?: string | null;
  communication_style?: string | null;
  preferred_languages?: string | null;
  ongoing_topics?: string[];
  writing_guidelines?: string | null;
  pinned_notes?: string | null;
  sample_replies?: string[];
  group_context?: string | null;
  shared_details?: SharedDetailItem[];
  style_metrics?: ProfileStyleMetrics | null;
  is_hidden?: boolean;
  merged_jids?: string[];
  last_analyzed_msg_ts?: number;
  pending_new_messages?: number;
  needs_ai_refresh?: boolean;
  allow_overwrite_pinned?: boolean;
  is_ai_update?: boolean;
}

function sanitizeDetails(items: SharedDetailItem[]): SharedDetailItem[] {
  const seen = new Set<string>();
  const out: SharedDetailItem[] = [];
  for (const d of items) {
    if (!d || !d.value || !String(d.value).trim()) continue;
    const item: SharedDetailItem = {
      type: d.type || 'other',
      label: String(d.label || d.type || 'Detail').trim(),
      value: String(d.value).trim(),
      ...(d.note ? { note: String(d.note).trim() } : {}),
    };
    const key = `${item.type}:${item.value.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export function upsertProfileSmartMerge(input: UpdateProfileInput): ContactProfile {
  const db = getDatabase();
  const accountId = input.account_id || 'default';
  const existing = getProfileByJid(input.jid, accountId);
  const now = Date.now();
  const isGroup = input.is_group ?? existing?.is_group ?? input.jid.endsWith('@g.us');

  const pinnedLabels =
    input.allow_overwrite_pinned && input.pinned_labels !== undefined
      ? Array.from(new Set(input.pinned_labels.map((s) => s.trim()).filter(Boolean)))
      : existing?.pinned_labels || [];

  const pinnedNotes =
    input.allow_overwrite_pinned && input.pinned_notes !== undefined
      ? input.pinned_notes
      : existing?.pinned_notes ?? null;

  const coreLabels =
    input.core_labels !== undefined
      ? Array.from(new Set(input.core_labels.map((s) => s.trim()).filter(Boolean)))
      : existing?.core_labels || (isGroup ? ['Group'] : []);

  const customTags =
    input.custom_tags !== undefined
      ? Array.from(new Set(input.custom_tags.map((s) => s.trim()).filter(Boolean)))
      : existing?.custom_tags || [];

  let ongoingTopics = existing?.ongoing_topics || [];
  if (input.ongoing_topics !== undefined) {
    if (input.allow_overwrite_pinned || input.is_ai_update) {
      ongoingTopics = Array.from(
        new Set(input.ongoing_topics.map((s) => s.trim()).filter(Boolean))
      ).slice(0, 12);
    } else {
      ongoingTopics = Array.from(
        new Set([...input.ongoing_topics.map((s) => s.trim()).filter(Boolean), ...ongoingTopics])
      ).slice(0, 12);
    }
  }

  let sharedDetails = existing?.shared_details || [];
  if (input.shared_details !== undefined) {
    sharedDetails = input.allow_overwrite_pinned
      ? sanitizeDetails(input.shared_details)
      : sanitizeDetails([...sharedDetails, ...input.shared_details]);
  }

  const merged: ContactProfile = {
    account_id: accountId,
    jid: input.jid,
    display_name:
      input.display_name !== undefined ? input.display_name : existing?.display_name || null,
    phone_number:
      input.phone_number !== undefined ? input.phone_number : existing?.phone_number || null,
    is_group: isGroup,
    core_labels: coreLabels,
    custom_tags: customTags,
    pinned_labels: pinnedLabels,
    relationship:
      input.relationship !== undefined ? input.relationship : existing?.relationship || null,
    bio_and_facts:
      input.bio_and_facts !== undefined ? input.bio_and_facts : existing?.bio_and_facts || null,
    communication_style:
      input.communication_style !== undefined
        ? input.communication_style
        : existing?.communication_style || null,
    preferred_languages:
      input.preferred_languages !== undefined
        ? input.preferred_languages
        : existing?.preferred_languages || null,
    ongoing_topics: ongoingTopics,
    writing_guidelines:
      input.writing_guidelines !== undefined
        ? input.writing_guidelines
        : existing?.writing_guidelines || null,
    pinned_notes: pinnedNotes,
    sample_replies:
      input.sample_replies !== undefined
        ? input.sample_replies.slice(0, 5)
        : existing?.sample_replies || [],
    group_context:
      input.group_context !== undefined ? input.group_context : existing?.group_context || null,
    shared_details: sharedDetails,
    style_metrics:
      input.style_metrics !== undefined ? input.style_metrics : existing?.style_metrics || null,
    is_hidden: input.is_hidden !== undefined ? input.is_hidden : existing?.is_hidden || false,
    merged_jids:
      input.merged_jids !== undefined
        ? Array.from(new Set(input.merged_jids.filter((j) => j && j !== input.jid)))
        : existing?.merged_jids || [],
    last_analyzed_msg_ts:
      input.last_analyzed_msg_ts !== undefined
        ? input.last_analyzed_msg_ts
        : existing?.last_analyzed_msg_ts || 0,
    pending_new_messages: input.is_ai_update
      ? 0
      : input.pending_new_messages !== undefined
      ? input.pending_new_messages
      : existing?.pending_new_messages || 0,
    needs_ai_refresh: input.is_ai_update
      ? false
      : input.needs_ai_refresh !== undefined
      ? input.needs_ai_refresh
      : existing?.needs_ai_refresh || false,
    created_at: existing?.created_at || now,
    updated_at: now,
    last_ai_updated_at: input.is_ai_update ? now : existing?.last_ai_updated_at || null,
  };

  db.prepare(`
    INSERT INTO contact_profiles (
      account_id, jid, display_name, phone_number, is_group,
      core_labels, custom_tags, pinned_labels,
      relationship, bio_and_facts, communication_style, preferred_languages,
      ongoing_topics, writing_guidelines, pinned_notes,
      sample_replies, group_context, shared_details, style_metrics, is_hidden, merged_jids,
      last_analyzed_msg_ts, pending_new_messages, needs_ai_refresh,
      created_at, updated_at, last_ai_updated_at
    ) VALUES (
      @account_id, @jid, @display_name, @phone_number, @is_group,
      @core_labels, @custom_tags, @pinned_labels,
      @relationship, @bio_and_facts, @communication_style, @preferred_languages,
      @ongoing_topics, @writing_guidelines, @pinned_notes,
      @sample_replies, @group_context, @shared_details, @style_metrics, @is_hidden, @merged_jids,
      @last_analyzed_msg_ts, @pending_new_messages, @needs_ai_refresh,
      @created_at, @updated_at, @last_ai_updated_at
    )
    ON CONFLICT(account_id, jid) DO UPDATE SET
      display_name = excluded.display_name,
      phone_number = excluded.phone_number,
      is_group = excluded.is_group,
      core_labels = excluded.core_labels,
      custom_tags = excluded.custom_tags,
      pinned_labels = excluded.pinned_labels,
      relationship = excluded.relationship,
      bio_and_facts = excluded.bio_and_facts,
      communication_style = excluded.communication_style,
      preferred_languages = excluded.preferred_languages,
      ongoing_topics = excluded.ongoing_topics,
      writing_guidelines = excluded.writing_guidelines,
      pinned_notes = excluded.pinned_notes,
      sample_replies = excluded.sample_replies,
      group_context = excluded.group_context,
      shared_details = excluded.shared_details,
      style_metrics = excluded.style_metrics,
      is_hidden = excluded.is_hidden,
      merged_jids = excluded.merged_jids,
      last_analyzed_msg_ts = excluded.last_analyzed_msg_ts,
      pending_new_messages = excluded.pending_new_messages,
      needs_ai_refresh = excluded.needs_ai_refresh,
      updated_at = excluded.updated_at,
      last_ai_updated_at = excluded.last_ai_updated_at
  `).run({
    ...merged,
    account_id: accountId,
    is_group: merged.is_group ? 1 : 0,
    core_labels: JSON.stringify(merged.core_labels),
    custom_tags: JSON.stringify(merged.custom_tags),
    pinned_labels: JSON.stringify(merged.pinned_labels),
    ongoing_topics: JSON.stringify(merged.ongoing_topics),
    sample_replies: JSON.stringify(merged.sample_replies),
    shared_details: JSON.stringify(merged.shared_details),
    style_metrics: merged.style_metrics ? JSON.stringify(merged.style_metrics) : null,
    is_hidden: merged.is_hidden ? 1 : 0,
    merged_jids: JSON.stringify(merged.merged_jids),
    needs_ai_refresh: merged.needs_ai_refresh ? 1 : 0,
  });

  profileEvents.emit('profile_updated', {
    account_id: accountId,
    jid: merged.jid,
    display_name: merged.display_name,
    needs_ai_refresh: merged.needs_ai_refresh,
  });

  return merged;
}

export function rebuildContactProfile(
  identifier: string,
  options?: { markNeedsAiRefresh?: boolean; accountId?: string }
): { profile: ContactProfile | null; recentMessages: ChatMessage[] } {
  const db = getDatabase();
  const accountId = options?.accountId && options.accountId !== 'all' ? options.accountId : 'default';
  const existing = getProfileByJid(identifier, accountId);
  const chat = findChat(identifier, accountId);
  const targetJid = existing
    ? existing.jid
    : chat
    ? chat.jid
    : identifier.includes('@')
    ? identifier
    : normalizePhoneNumber(identifier, accountId).jid;
  const isGroup = targetJid.endsWith('@g.us');
  const queryJids = existing
    ? Array.from(new Set([targetJid, ...(existing.merged_jids || [])]))
    : [targetJid];
  const jidPlaceholders = queryJids.map(() => '?').join(',');

  const chatMessages = db
    .prepare(
      `SELECT * FROM messages WHERE account_id = ? AND chat_jid IN (${jidPlaceholders}) ORDER BY timestamp DESC`
    )
    .all(accountId, ...queryJids) as MessageRow[];

  let groupMessages: MessageRow[] = [];
  let sharedGroups: string[] = [];
  if (!isGroup) {
    groupMessages = db
      .prepare(
        `SELECT * FROM messages WHERE account_id = ? AND sender_jid IN (${jidPlaceholders}) AND chat_jid LIKE '%@g.us' ORDER BY timestamp DESC`
      )
      .all(accountId, ...queryJids) as MessageRow[];

    const groupRows = db
      .prepare(
        `SELECT DISTINCT c.name, m.chat_jid
         FROM messages m
         LEFT JOIN chats c ON m.chat_jid = c.jid AND m.account_id = c.account_id
         WHERE m.account_id = ? AND m.sender_jid IN (${jidPlaceholders}) AND m.chat_jid LIKE '%@g.us'`
      )
      .all(accountId, ...queryJids) as Array<{ name: string | null; chat_jid: string }>;
    sharedGroups = groupRows.map((g) => g.name || g.chat_jid).filter(Boolean);
  }

  const allMessages = [...chatMessages, ...groupMessages];
  if (allMessages.length === 0 && !chat) {
    return { profile: null, recentMessages: [] };
  }

  const myMessages = chatMessages.filter((m) => m.from_me === 1);
  const theirMessages = [
    ...chatMessages.filter((m) => m.from_me === 0),
    ...groupMessages.filter((m) => m.from_me === 0),
  ];

  const myTexts = myMessages.map((m) => m.text || '').filter((t) => t && !t.startsWith('['));
  const theirTexts = theirMessages.map((m) => m.text || '').filter((t) => t && !t.startsWith('['));

  const avgMyLen =
    myTexts.length > 0 ? Math.round(myTexts.reduce((s, t) => s + t.length, 0) / myTexts.length) : 0;
  const avgTheirLen =
    theirTexts.length > 0
      ? Math.round(theirTexts.reduce((s, t) => s + t.length, 0) / theirTexts.length)
      : 0;

  const myEmojis = extractTopEmojis(myTexts);
  const theirEmojis = extractTopEmojis(theirTexts);

  const myLowercaseCount = myTexts.filter((t) => /^[a-zäöüß]/.test(t.trim())).length;
  const myLowercaseRate =
    myTexts.length > 0 ? Number((myLowercaseCount / myTexts.length).toFixed(2)) : 0;

  const detectedLanguages = detectLanguages([...myTexts, ...theirTexts]);
  const sampleReplies = extractSampleReplies(myMessages, 5);

  const styleMetrics: ProfileStyleMetrics = {
    avg_their_msg_length: avgTheirLen,
    avg_my_msg_length: avgMyLen,
    their_top_emojis: theirEmojis.top,
    my_top_emojis: myEmojis.top,
    their_emoji_rate: theirEmojis.rate,
    my_emoji_rate: myEmojis.rate,
    my_lowercase_rate: myLowercaseRate,
    detected_languages: detectedLanguages,
    total_messages: allMessages.length,
    their_messages: theirMessages.length,
    my_messages: myMessages.length,
  };

  const latestTs = allMessages.reduce((max, m) => Math.max(max, Number(m.timestamp) || 0), 0);

  let groupContext = existing?.group_context || null;
  if (isGroup) {
    const participantRows = db
      .prepare(
        `SELECT sender_name, sender_jid, COUNT(*) as cnt
         FROM messages
         WHERE account_id = ? AND chat_jid = ? AND from_me = 0
         GROUP BY sender_jid
         ORDER BY cnt DESC
         LIMIT 8`
      )
      .all(accountId, targetJid) as Array<{
      sender_name: string | null;
      sender_jid: string;
      cnt: number;
    }>;
    if (participantRows.length > 0) {
      const topMembers = participantRows
        .map((r) => `${r.sender_name || r.sender_jid} (${r.cnt})`)
        .join(', ');
      groupContext = `Active members: ${topMembers}`;
    }
  } else if (sharedGroups.length > 0) {
    groupContext = `Shared groups: ${sharedGroups.join(', ')}`;
  }

  let autoStyle = existing?.communication_style || null;
  if (!autoStyle && allMessages.length > 0) {
    const lengthDesc =
      avgMyLen === 0
        ? 'No outgoing messages yet'
        : avgMyLen < 35
        ? 'short, punchy messages'
        : avgMyLen < 90
        ? 'medium-length conversational messages'
        : 'detailed, longer messages';
    const caseDesc =
      myLowercaseRate > 0.6
        ? 'mostly lowercase/casual'
        : myLowercaseRate > 0.25
        ? 'mixed capitalization'
        : 'standard capitalization';
    const emojiDesc =
      myEmojis.top.length > 0
        ? `frequently uses emojis like ${myEmojis.top.join(' ')}`
        : 'minimal emoji usage';
    autoStyle = `Auto-analyzed: ${lengthDesc}, ${caseDesc}, ${emojiDesc}.`;
  }

  const autoLanguages =
    existing?.preferred_languages ||
    (detectedLanguages.length > 0 ? detectedLanguages.join(' / ') : null);

  let coreLabels = existing?.core_labels || [];
  if (coreLabels.length === 0) {
    const nameLower = (chat?.name || '').toLowerCase();
    if (isGroup) coreLabels = ['Group'];
    if (nameLower.includes('trip') || nameLower.includes('travel') || nameLower.includes('vacation')) {
      coreLabels = Array.from(new Set([...coreLabels, 'Travel']));
    }
  }

  const candidateExisting =
    existing?.display_name && !isOwnerDisplayName(existing.display_name)
      ? existing.display_name
      : null;
  const candidateChat = chat?.name && !isOwnerDisplayName(chat.name) ? chat.name : null;
  const candidateMsg =
    theirMessages
      .map((m) => (m.sender_name || '').replace(/^~/, '').trim())
      .find((n) => n && !isOwnerDisplayName(n)) || null;

  const displayName = candidateExisting || candidateChat || candidateMsg || null;

  let resolvedPhone: string | null = existing?.phone_number || chat?.phone_number || null;
  if (isGroup) {
    resolvedPhone = null;
  } else if (targetJid.endsWith('@s.whatsapp.net')) {
    resolvedPhone = targetJid.split('@')[0].split(':')[0].replace(/\D/g, '') || resolvedPhone;
  } else if (resolvedPhone && resolvedPhone === targetJid.split('@')[0]) {
    resolvedPhone = null;
  }

  const profile = upsertProfileSmartMerge({
    account_id: accountId,
    jid: targetJid,
    display_name: displayName,
    phone_number: resolvedPhone,
    is_group: isGroup,
    core_labels: coreLabels,
    communication_style: autoStyle,
    preferred_languages: autoLanguages,
    sample_replies: sampleReplies.length > 0 ? sampleReplies : existing?.sample_replies || [],
    group_context: groupContext,
    style_metrics: styleMetrics,
    last_analyzed_msg_ts: latestTs,
    needs_ai_refresh:
      options?.markNeedsAiRefresh !== undefined
        ? options.markNeedsAiRefresh
        : existing?.last_ai_updated_at === null,
  });

  return {
    profile,
    recentMessages: chatMessages.slice(0, 40).reverse(),
  };
}

export function notifyNewMessageForProfiling(msg: ChatMessage): void {
  const accountId = msg.account_id || 'default';
  const jidsToNotify = [msg.chat_jid];
  if (
    msg.chat_jid.endsWith('@g.us') &&
    !msg.from_me &&
    msg.sender_jid &&
    msg.sender_jid !== msg.chat_jid
  ) {
    jidsToNotify.push(msg.sender_jid);
  }

  const trivial = isTrivialMessage(msg.text || '');

  for (const jid of jidsToNotify) {
    const key = `${accountId}:${jid}`;
    const nextCount = (pendingMessageCounts.get(key) || 0) + 1;
    pendingMessageCounts.set(key, nextCount);
    const messageTimestamp = Number(msg.timestamp) || 0;
    if (messageTimestamp > (pendingNewestMessageTimestamps.get(key) || 0)) {
      pendingNewestMessageTimestamps.set(key, messageTimestamp);
    }

    if (trivial && nextCount < 3) {
      continue;
    }

    const existingTimer = pendingTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      const count = pendingMessageCounts.get(key) || 1;
      pendingMessageCounts.delete(key);
      const newestMessageTimestamp = pendingNewestMessageTimestamps.get(key) || 0;
      pendingNewestMessageTimestamps.delete(key);
      try {
        const existing = getProfileByJid(jid, accountId);
        if (
          existing?.last_ai_updated_at &&
          newestMessageTimestamp > 0 &&
          existing.last_ai_updated_at >= newestMessageTimestamp
        ) {
          logger.info(
            `[profiles:${accountId}] Skipping auto-refresh for ${jid}: AI already updated after the pending message`
          );
          return;
        }
        rebuildContactProfile(jid, { markNeedsAiRefresh: true, accountId });
        upsertProfileSmartMerge({
          account_id: accountId,
          jid,
          pending_new_messages: (existing?.pending_new_messages || 0) + count,
          needs_ai_refresh: true,
        });
        logger.info(`[profiles:${accountId}] Auto-updated ${jid} (${count} new msgs)`);
      } catch (err) {
        logger.warn({ err: err }, `[profiles:${accountId}] Auto-update failed for ${jid}:`);
      }
    }, DEBOUNCE_MS);

    pendingTimers.set(key, timer);
    timer.unref?.();
  }
}

/**
 * A successful MCP reply means the AI just used the latest profile and
 * conversation context. Refresh the deterministic baseline and clear the
 * pending AI-refresh state for that chat so the badge does not linger.
 */
export function markProfileRefreshedAfterReply(
  accountId: string,
  chatJid: string
): ContactProfile | null {
  const key = `${accountId}:${chatJid}`;
  const timer = pendingTimers.get(key);
  if (timer) clearTimeout(timer);
  pendingTimers.delete(key);
  pendingMessageCounts.delete(key);
  pendingNewestMessageTimestamps.delete(key);

  const { profile } = rebuildContactProfile(chatJid, {
    markNeedsAiRefresh: false,
    accountId,
  });
  if (!profile) return null;

  const refreshed = upsertProfileSmartMerge({
    account_id: accountId,
    jid: chatJid,
    pending_new_messages: 0,
    needs_ai_refresh: false,
    is_ai_update: true,
  });
  logger.info(`[profiles:${accountId}] Auto-refreshed profile after reply for ${chatJid}`);
  return refreshed;
}

export function backfillTopProfiles(
  limit = 40,
  accountId?: string
): { created: number; total_checked: number } {
  const db = getDatabase();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const topChats = (
    useFilter
      ? db
          .prepare(
            `SELECT account_id, chat_jid, COUNT(*) as msg_count
             FROM messages
             WHERE chat_jid != 'status@broadcast' AND account_id = ?
             GROUP BY account_id, chat_jid
             ORDER BY msg_count DESC
             LIMIT ?`
          )
          .all(accountId, limit)
      : db
          .prepare(
            `SELECT account_id, chat_jid, COUNT(*) as msg_count
             FROM messages
             WHERE chat_jid != 'status@broadcast'
             GROUP BY account_id, chat_jid
             ORDER BY msg_count DESC
             LIMIT ?`
          )
          .all(limit)
  ) as Array<{ account_id: string; chat_jid: string; msg_count: number }>;

  let created = 0;
  for (const row of topChats) {
    const acctId = row.account_id || 'default';
    const existing = getProfileByJid(row.chat_jid, acctId);
    if (!existing || existing.last_analyzed_msg_ts === 0) {
      rebuildContactProfile(row.chat_jid, { markNeedsAiRefresh: true, accountId: acctId });
      created++;
    }
  }

  logger.info(
    `[profiles] Backfill complete: ${created} created/updated across ${topChats.length} active chats.`
  );
  return { created, total_checked: topChats.length };
}

export function setProfileHidden(
  jid: string,
  hidden: boolean,
  accountId?: string
): ContactProfile | null {
  const existing = getProfileByJid(jid, accountId);
  if (!existing) return null;
  return upsertProfileSmartMerge({
    account_id: existing.account_id || accountId || 'default',
    jid: existing.jid,
    is_hidden: hidden,
    allow_overwrite_pinned: true,
  });
}

export function getProfileRecentMessages(
  jid: string,
  limit = 40,
  accountId?: string
): ChatMessage[] {
  const db = getDatabase();
  const effectiveAccountId = accountId && accountId !== 'all' ? accountId : 'default';
  const jids = getAllJidsForProfile(jid, effectiveAccountId);
  const placeholders = jids.map(() => '?').join(',');
  const effectiveLimit = Math.min(Math.max(1, limit), 100);
  const rows = db
    .prepare(
      `SELECT * FROM messages WHERE account_id = ? AND chat_jid IN (${placeholders}) ORDER BY timestamp DESC LIMIT ?`
    )
    .all(effectiveAccountId, ...jids, effectiveLimit) as MessageRow[];
  return rows.reverse();
}

export function mergeContactProfiles(
  primaryJid: string,
  secondaryJid: string,
  accountId?: string
): ContactProfile | null {
  if (!primaryJid || !secondaryJid || primaryJid === secondaryJid) return null;
  const effectiveAccountId = accountId && accountId !== 'all' ? accountId : 'default';
  const primary = getProfileByJid(primaryJid, effectiveAccountId);
  const secondary = getProfileByJid(secondaryJid, effectiveAccountId);
  if (!primary || !secondary || primary.jid === secondary.jid) return null;

  const db = getDatabase();
  const mergedJids = Array.from(
    new Set([...(primary.merged_jids || []), secondary.jid, ...(secondary.merged_jids || [])])
  ).filter((j) => j !== primary.jid);

  const combinedCoreLabels = Array.from(
    new Set([...primary.core_labels, ...secondary.core_labels])
  );
  const combinedCustomTags = Array.from(
    new Set([...primary.custom_tags, ...secondary.custom_tags])
  );
  const combinedPinnedLabels = Array.from(
    new Set([...primary.pinned_labels, ...secondary.pinned_labels])
  );
  const combinedTopics = Array.from(
    new Set([...primary.ongoing_topics, ...secondary.ongoing_topics])
  ).slice(0, 12);

  const combinedPinnedNotes =
    primary.pinned_notes && secondary.pinned_notes
      ? `${primary.pinned_notes}\n---\n${secondary.pinned_notes}`
      : primary.pinned_notes || secondary.pinned_notes || null;

  upsertProfileSmartMerge({
    account_id: effectiveAccountId,
    jid: primary.jid,
    display_name: primary.display_name || secondary.display_name || null,
    phone_number: primary.phone_number || secondary.phone_number || null,
    core_labels: combinedCoreLabels,
    custom_tags: combinedCustomTags,
    pinned_labels: combinedPinnedLabels,
    relationship: primary.relationship || secondary.relationship || null,
    bio_and_facts: primary.bio_and_facts || secondary.bio_and_facts || null,
    communication_style: primary.communication_style || secondary.communication_style || null,
    preferred_languages: primary.preferred_languages || secondary.preferred_languages || null,
    ongoing_topics: combinedTopics,
    writing_guidelines: primary.writing_guidelines || secondary.writing_guidelines || null,
    pinned_notes: combinedPinnedNotes,
    shared_details: [...(primary.shared_details || []), ...(secondary.shared_details || [])],
    merged_jids: mergedJids,
    allow_overwrite_pinned: true,
  });

  db.prepare('DELETE FROM contact_profiles WHERE account_id = ? AND jid = ?').run(
    effectiveAccountId,
    secondary.jid
  );

  const { profile } = rebuildContactProfile(primary.jid, {
    markNeedsAiRefresh: true,
    accountId: effectiveAccountId,
  });
  return profile ? enrichProfileForUi(profile, true) : null;
}

export { CORE_PROFILE_LABELS };
