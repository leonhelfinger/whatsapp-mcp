import type { ChatMessage, ChatRow, ChatSummary, MessageRow } from '../types.js';
import { getPrimaryAccountId } from './accounts.js';
import { getDatabase } from './connection.js';

import { logger } from '../logger.js';
function sanitizeMessage(msg: ChatMessage): ChatMessage {
  const accountId = msg.account_id || 'default';
  return {
    id: String(msg.id || `msg_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`),
    account_id: accountId,
    chat_jid: String(msg.chat_jid),
    sender_jid: String(msg.sender_jid || msg.chat_jid),
    sender_name: msg.sender_name ? String(msg.sender_name) : null,
    phone_number: msg.phone_number ? String(msg.phone_number) : null,
    text: String(msg.text || '[Non-text message]'),
    timestamp: Number(msg.timestamp) || Date.now(),
    from_me: msg.from_me ? 1 : 0,
    is_read: msg.is_read ? 1 : 0,
    raw_json: msg.raw_json ? String(msg.raw_json) : null,
  };
}

export function saveMessage(msg: ChatMessage): void {
  const db = getDatabase();
  const safeMsg = sanitizeMessage(msg);
  const accountId = safeMsg.account_id || 'default';

  const insertStmt = db.prepare(`
    INSERT INTO messages (
      id, account_id, chat_jid, sender_jid, sender_name, phone_number,
      text, timestamp, from_me, is_read, raw_json
    ) VALUES (
      @id, @account_id, @chat_jid, @sender_jid, @sender_name, @phone_number,
      @text, @timestamp, @from_me, @is_read, @raw_json
    )
    ON CONFLICT(account_id, id) DO UPDATE SET
      chat_jid = excluded.chat_jid,
      sender_jid = excluded.sender_jid,
      sender_name = excluded.sender_name,
      phone_number = excluded.phone_number,
      text = excluded.text,
      timestamp = excluded.timestamp,
      from_me = excluded.from_me,
      is_read = excluded.is_read,
      raw_json = excluded.raw_json
  `);

  const updateChatStmt = db.prepare(`
    INSERT INTO chats (account_id, jid, name, phone_number, last_message_text, last_active_time, unread_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, jid) DO UPDATE SET
      name = COALESCE(excluded.name, chats.name),
      phone_number = COALESCE(excluded.phone_number, chats.phone_number),
      last_message_text = excluded.last_message_text,
      last_active_time = excluded.last_active_time,
      unread_count = CASE
        WHEN excluded.unread_count > 0 THEN chats.unread_count + 1
        ELSE chats.unread_count
      END
  `);

  const isIncomingUnread = safeMsg.from_me === 0 && safeMsg.is_read === 0 ? 1 : 0;
  const isGroup = safeMsg.chat_jid.includes('@g.us');
  const chatDisplayName = !isGroup && safeMsg.from_me === 0 ? safeMsg.sender_name : null;

  const transaction = db.transaction(() => {
    insertStmt.run(safeMsg);
    updateChatStmt.run(
      accountId,
      safeMsg.chat_jid,
      chatDisplayName,
      safeMsg.phone_number,
      safeMsg.text,
      safeMsg.timestamp,
      isIncomingUnread
    );
  });

  transaction();
}

export function saveMessagesBatch(msgs: ChatMessage[]): number {
  if (msgs.length === 0) return 0;
  const db = getDatabase();

  const insertStmt = db.prepare(`
    INSERT INTO messages (
      id, account_id, chat_jid, sender_jid, sender_name, phone_number,
      text, timestamp, from_me, is_read, raw_json
    ) VALUES (
      @id, @account_id, @chat_jid, @sender_jid, @sender_name, @phone_number,
      @text, @timestamp, @from_me, @is_read, @raw_json
    )
    ON CONFLICT(account_id, id) DO UPDATE SET
      chat_jid = excluded.chat_jid,
      sender_jid = excluded.sender_jid,
      sender_name = excluded.sender_name,
      phone_number = excluded.phone_number,
      text = excluded.text,
      timestamp = excluded.timestamp,
      from_me = excluded.from_me,
      is_read = excluded.is_read,
      raw_json = excluded.raw_json
  `);

  const updateChatStmt = db.prepare(`
    INSERT INTO chats (account_id, jid, name, phone_number, last_message_text, last_active_time, unread_count)
    VALUES (?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(account_id, jid) DO UPDATE SET
      name = COALESCE(excluded.name, chats.name),
      phone_number = COALESCE(excluded.phone_number, chats.phone_number),
      last_message_text = COALESCE(excluded.last_message_text, chats.last_message_text),
      last_active_time = MAX(COALESCE(chats.last_active_time, 0), excluded.last_active_time)
  `);

  let count = 0;
  const insertMany = db.transaction((items: ChatMessage[]) => {
    for (const msg of items) {
      try {
        const safeMsg = sanitizeMessage(msg);
        const accountId = safeMsg.account_id || 'default';
        insertStmt.run(safeMsg);
        const isGroup = safeMsg.chat_jid.includes('@g.us');
        const chatDisplayName = !isGroup && safeMsg.from_me === 0 ? safeMsg.sender_name : null;
        updateChatStmt.run(
          accountId,
          safeMsg.chat_jid,
          chatDisplayName,
          safeMsg.phone_number,
          safeMsg.text,
          safeMsg.timestamp
        );
        count++;
      } catch (err) {
        logger.warn({ err: err }, '[db] Skipping malformed message in batch:');
      }
    }
  });

  insertMany(msgs);
  return count;
}

export function upsertChatRecord(
  jid: string,
  name?: string | null,
  phoneNumber?: string | null,
  lastActiveTime?: number | null,
  lastMessageText?: string | null,
  accountId: string = 'default'
): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO chats (account_id, jid, name, phone_number, last_message_text, last_active_time, unread_count)
    VALUES (?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(account_id, jid) DO UPDATE SET
      name = COALESCE(excluded.name, chats.name),
      phone_number = COALESCE(excluded.phone_number, chats.phone_number),
      last_message_text = COALESCE(excluded.last_message_text, chats.last_message_text),
      last_active_time = COALESCE(excluded.last_active_time, chats.last_active_time)
  `).run(
    accountId,
    jid,
    name || null,
    phoneNumber || null,
    lastMessageText || null,
    lastActiveTime || Date.now()
  );
}

export function findChat(identifier: string, accountId?: string): ChatRow | null {
  const db = getDatabase();
  const trimmed = identifier.trim();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const acctSql = useFilter ? ' AND account_id = ?' : '';
  const acctParams = useFilter ? [accountId!] : [];

  const byJid = db
    .prepare(`SELECT * FROM chats WHERE jid = ?${acctSql} LIMIT 1`)
    .get(trimmed, ...acctParams) as ChatRow | undefined;
  if (byJid) return byJid;

  const byName = db
    .prepare(`SELECT * FROM chats WHERE LOWER(name) = LOWER(?)${acctSql} LIMIT 1`)
    .get(trimmed, ...acctParams) as ChatRow | undefined;
  if (byName) return byName;

  const bySubName = db
    .prepare(`SELECT * FROM chats WHERE LOWER(name) LIKE LOWER(?)${acctSql} LIMIT 1`)
    .get(`%${trimmed}%`, ...acctParams) as ChatRow | undefined;
  if (bySubName) return bySubName;

  const digitsOnly = trimmed.replace(/\D/g, '');
  if (digitsOnly.length >= 4) {
    const byPhone = db
      .prepare(`SELECT * FROM chats WHERE (phone_number = ? OR jid LIKE ?)${acctSql} LIMIT 1`)
      .get(digitsOnly, `${digitsOnly}@%`, ...acctParams) as ChatRow | undefined;
    if (byPhone) return byPhone;
  }

  return null;
}

export function normalizePhoneNumber(
  input: string,
  accountId?: string
): { jid: string; cleanNumber: string } {
  const cleaned = input.trim();
  if (cleaned.endsWith('@s.whatsapp.net') || cleaned.endsWith('@g.us') || cleaned.endsWith('@lid')) {
    const cleanNumber = cleaned.split('@')[0].replace(/\D/g, '');
    return { jid: cleaned, cleanNumber };
  }

  const existingChat = findChat(cleaned, accountId);
  if (existingChat) {
    return {
      jid: existingChat.jid,
      cleanNumber: existingChat.phone_number || existingChat.jid.split('@')[0].replace(/\D/g, ''),
    };
  }

  const digitsOnly = cleaned.replace(/\D/g, '');
  if (digitsOnly.length >= 4 && !/[a-zA-Z]/.test(cleaned)) {
    return {
      jid: `${digitsOnly}@s.whatsapp.net`,
      cleanNumber: digitsOnly,
    };
  }

  return {
    jid: cleaned,
    cleanNumber: digitsOnly,
  };
}

export function getUnreadMessages(
  limit: number = 50,
  markAsRead: boolean = true,
  accountId?: string
): ChatMessage[] {
  const db = getDatabase();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const acctSql = useFilter ? ' AND account_id = ?' : '';
  const acctParams = useFilter ? [accountId!] : [];

  const rows = db
    .prepare(`
      SELECT * FROM messages
      WHERE from_me = 0 AND is_read = 0${acctSql}
      ORDER BY timestamp ASC
      LIMIT ?
    `)
    .all(...acctParams, limit) as MessageRow[];

  if (markAsRead && rows.length > 0) {
    const updateStmt = db.prepare(
      'UPDATE messages SET is_read = 1 WHERE account_id = ? AND id = ?'
    );

    const transaction = db.transaction(() => {
      for (const row of rows) {
        updateStmt.run(row.account_id || 'default', row.id);
      }
      db.prepare(`
        UPDATE chats SET unread_count = (
          SELECT COUNT(*) FROM messages
          WHERE messages.chat_jid = chats.jid
            AND messages.account_id = chats.account_id
            AND from_me = 0 AND is_read = 0
        )
      `).run();
    });
    transaction();
  }

  return rows;
}

/**
 * Look up one message. With an account, the composite key is exact.
 * Without one, prefer the primary account and fall back to the latest match.
 */
export function getMessageById(
  messageId: string,
  accountId?: string | null
): MessageRow | undefined {
  const db = getDatabase();
  if (accountId && accountId !== 'all') {
    return db
      .prepare('SELECT * FROM messages WHERE id = ? AND account_id = ?')
      .get(messageId, accountId) as MessageRow | undefined;
  }
  return db
    .prepare(
      `SELECT * FROM messages WHERE id = ?
       ORDER BY (account_id = ?) DESC, timestamp DESC
       LIMIT 1`
    )
    .get(messageId, getPrimaryAccountId()) as MessageRow | undefined;
}

/** Read the messages directly before and after a target message in its chat. */
export function getMessageContext(
  messageId: string,
  accountId?: string | null,
  before: number = 5,
  after: number = 5
): { target: MessageRow; before: MessageRow[]; after: MessageRow[] } | null {
  const target = getMessageById(messageId, accountId);
  if (!target) return null;
  const db = getDatabase();
  const acct = target.account_id || 'default';
  const older = db
    .prepare(
      `SELECT * FROM messages
       WHERE account_id = ? AND chat_jid = ?
         AND (timestamp < ? OR (timestamp = ? AND id < ?))
       ORDER BY timestamp DESC, id DESC
       LIMIT ?`
    )
    .all(acct, target.chat_jid, target.timestamp, target.timestamp, target.id, before) as MessageRow[];
  const newer = db
    .prepare(
      `SELECT * FROM messages
       WHERE account_id = ? AND chat_jid = ?
         AND (timestamp > ? OR (timestamp = ? AND id > ?))
       ORDER BY timestamp ASC, id ASC
       LIMIT ?`
    )
    .all(acct, target.chat_jid, target.timestamp, target.timestamp, target.id, after) as MessageRow[];
  return { target, before: older.reverse(), after: newer };
}

export function getChatHistory(
  identifier: string,
  limit: number = 20,
  accountId?: string
): { chat: ChatRow | { account_id: string; jid: string; name: null; phone_number: string | null } | null; messages: ChatMessage[] } {
  const db = getDatabase();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const matchedChat = findChat(identifier, accountId);

  if (!matchedChat && /[a-zA-Z]/.test(identifier) && !identifier.includes('@')) {
    return { chat: null, messages: [] };
  }

  const effectiveAccountId = useFilter ? accountId! : matchedChat?.account_id;
  const acctSql = effectiveAccountId ? ' AND account_id = ?' : '';
  const acctParams = effectiveAccountId ? [effectiveAccountId] : [];

  const targetJid = matchedChat ? matchedChat.jid : normalizePhoneNumber(identifier, accountId).jid;
  const isGroup = targetJid.includes('@g.us');
  const cleanNumber =
    matchedChat?.phone_number || (isGroup ? null : targetJid.split('@')[0].replace(/\D/g, ''));

  let rows: MessageRow[];
  if (isGroup) {
    rows = db
      .prepare(`
        SELECT * FROM messages
        WHERE chat_jid = ?${acctSql}
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(targetJid, ...acctParams, limit) as MessageRow[];
  } else if (cleanNumber) {
    rows = db
      .prepare(`
        SELECT * FROM messages
        WHERE (chat_jid = ? OR phone_number = ? OR sender_jid = ?)${acctSql}
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(targetJid, cleanNumber, targetJid, ...acctParams, limit) as MessageRow[];
  } else {
    rows = db
      .prepare(`
        SELECT * FROM messages
        WHERE (chat_jid = ? OR sender_jid = ?)${acctSql}
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(targetJid, targetJid, ...acctParams, limit) as MessageRow[];
  }

  return {
    chat: matchedChat || {
      account_id: effectiveAccountId || 'default',
      jid: targetJid,
      name: null,
      phone_number: cleanNumber,
    },
    messages: rows.reverse(),
  };
}

export function listRecentChats(
  limit: number = 30,
  accountId?: string
): (ChatSummary & { is_group: boolean })[] {
  const db = getDatabase();
  const useFilter = Boolean(accountId && accountId !== 'all');
  const whereSql = useFilter ? 'WHERE c.account_id = ?' : '';
  const params = useFilter ? [accountId!, limit] : [limit];

  const rows = db
    .prepare(`
      SELECT
        c.account_id,
        c.jid,
        c.name,
        c.phone_number,
        c.last_message_text,
        c.last_active_time,
        (SELECT COUNT(*) FROM messages m WHERE m.chat_jid = c.jid AND m.account_id = c.account_id AND m.from_me = 0 AND m.is_read = 0) AS unread_count
      FROM chats c
      ${whereSql}
      ORDER BY c.last_active_time DESC
      LIMIT ?
    `)
    .all(...params) as ChatSummary[];

  return rows.map((r) => ({
    ...r,
    is_group: r.jid.endsWith('@g.us'),
  }));
}

export function searchChats(
  query: string,
  limit: number = 20,
  accountId?: string
): (ChatSummary & { is_group: boolean })[] {
  const db = getDatabase();
  const searchPattern = `%${query.trim()}%`;
  const useFilter = Boolean(accountId && accountId !== 'all');
  const acctSql = useFilter ? ' AND c.account_id = ?' : '';
  const acctParams = useFilter ? [accountId!] : [];

  const rows = db
    .prepare(`
      SELECT
        c.account_id,
        c.jid,
        c.name,
        c.phone_number,
        c.last_message_text,
        c.last_active_time,
        (SELECT COUNT(*) FROM messages m WHERE m.chat_jid = c.jid AND m.account_id = c.account_id AND m.from_me = 0 AND m.is_read = 0) AS unread_count
      FROM chats c
      WHERE (LOWER(c.name) LIKE LOWER(?)
         OR c.jid LIKE ?
         OR c.phone_number LIKE ?
         OR LOWER(c.last_message_text) LIKE LOWER(?))${acctSql}
      ORDER BY c.last_active_time DESC
      LIMIT ?
    `)
    .all(searchPattern, searchPattern, searchPattern, searchPattern, ...acctParams, limit) as ChatSummary[];

  return rows.map((r) => ({
    ...r,
    is_group: r.jid.endsWith('@g.us'),
  }));
}

interface FeedMessageRow extends MessageRow {
  chat_name: string | null;
  is_group: number;
}

export function getRecentMessagesFeed(
  limit: number = 50,
  chatType: 'all' | 'groups_only' | 'direct_only' = 'all',
  accountId?: string
): (ChatMessage & { chat_name: string | null; is_group: boolean })[] {
  const db = getDatabase();
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (chatType === 'groups_only') {
    clauses.push("m.chat_jid LIKE '%@g.us'");
  } else if (chatType === 'direct_only') {
    clauses.push("m.chat_jid NOT LIKE '%@g.us'");
  }
  if (accountId && accountId !== 'all') {
    clauses.push('m.account_id = ?');
    params.push(accountId);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);

  const rows = db
    .prepare(`
      SELECT
        m.*,
        c.name as chat_name,
        CASE WHEN m.chat_jid LIKE '%@g.us' THEN 1 ELSE 0 END as is_group
      FROM messages m
      LEFT JOIN chats c ON m.chat_jid = c.jid AND m.account_id = c.account_id
      ${whereSql}
      ORDER BY m.timestamp DESC
      LIMIT ?
    `)
    .all(...params) as FeedMessageRow[];

  return rows.map((r) => ({
    ...r,
    is_group: Boolean(r.is_group),
  }));
}

export interface MessageCursor {
  timestamp: number;
  id: string;
}

export interface MessagesAfterCursorFilter {
  chatJid?: string;
  fromMe?: boolean;
}

/**
 * Read messages strictly after a stable (timestamp, id) cursor.
 * Used by wait_for_messages to return backlog before starting a long poll.
 */
export function getMessagesAfterCursor(
  cursor: MessageCursor,
  limit: number = 20,
  accountId?: string,
  filters: MessagesAfterCursorFilter = {}
): (ChatMessage & { chat_name: string | null; is_group: boolean })[] {
  const db = getDatabase();
  const clauses = ['(m.timestamp > ? OR (m.timestamp = ? AND m.id > ?))'];
  const params: Array<string | number> = [cursor.timestamp, cursor.timestamp, cursor.id];

  if (accountId && accountId !== 'all') {
    clauses.push('m.account_id = ?');
    params.push(accountId);
  }
  if (filters.chatJid) {
    clauses.push('m.chat_jid = ?');
    params.push(filters.chatJid);
  }
  if (filters.fromMe !== undefined) {
    clauses.push('m.from_me = ?');
    params.push(filters.fromMe ? 1 : 0);
  }
  params.push(limit);

  const rows = db
    .prepare(`
      SELECT
        m.*,
        c.name as chat_name,
        CASE WHEN m.chat_jid LIKE '%@g.us' THEN 1 ELSE 0 END as is_group
      FROM messages m
      LEFT JOIN chats c ON m.chat_jid = c.jid AND m.account_id = c.account_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY m.timestamp ASC, m.id ASC
      LIMIT ?
    `)
    .all(...params) as FeedMessageRow[];

  return rows.map((row) => ({ ...row, is_group: Boolean(row.is_group) }));
}

export function getAllChatHistories(
  limitPerChat: number = 5,
  onlyActive: boolean = true,
  accountId?: string
): {
  chat: ChatSummary & { is_group: boolean };
  message_count: number;
  messages: ChatMessage[];
}[] {
  const db = getDatabase();
  const chats = listRecentChats(100, accountId);
  const results: Array<{
    chat: ChatSummary & { is_group: boolean };
    message_count: number;
    messages: ChatMessage[];
  }> = [];

  for (const c of chats) {
    const msgs = db
      .prepare(`
        SELECT * FROM messages
        WHERE chat_jid = ? AND account_id = ?
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(c.jid, c.account_id || 'default', limitPerChat) as MessageRow[];

    if (onlyActive && msgs.length === 0) {
      continue;
    }

    results.push({
      chat: c,
      message_count: msgs.length,
      messages: msgs.reverse(),
    });
  }

  return results;
}

export interface MessageSearchFilters {
  chat?: string;
  from_me?: boolean;
  after?: string | number;
  before?: string | number;
  unanswered?: boolean;
  has_media?: boolean;
}

/** Accept an ISO date string, timestamp string or Unix ms value. */
export function parseSearchTimestamp(value: string | number): number {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return Math.trunc(value);
    throw new Error('Timestamp must be a finite Unix millisecond value.');
  }

  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return parsed;
  throw new Error(`Invalid timestamp "${value}". Use an ISO date or Unix milliseconds.`);
}

/**
 * Turn arbitrary user text into a safe FTS5 phrase/prefix query. Only Unicode
 * letters and numbers are kept, then each token is quoted, so FTS5 operators
 * such as "-", ":", quotes, "@" and "+" can never reach the parser raw.
 */
export function buildFts5Query(query: string): string | null {
  const tokens = query.match(/[\p{L}\p{N}]+/gu) || [];
  const unique = Array.from(new Set(tokens.map((token) => token.toLowerCase()))).slice(0, 24);
  if (unique.length === 0) return null;
  return unique.map((token) => `"${token.replace(/"/g, '""')}"*`).join(' AND ');
}

function resolveSearchChatJids(chat: string, accountId?: string): string[] | null {
  const db = getDatabase();
  const trimmed = chat.trim();
  if (!trimmed) return null;

  const matched = findChat(trimmed, accountId);
  let jid = matched?.jid || null;
  if (!jid) {
    if (trimmed.includes('@')) {
      jid = trimmed;
    } else {
      const digits = trimmed.replace(/\D/g, '');
      if (digits.length >= 4 && !/[a-zA-Z]/.test(trimmed)) {
        jid = `${digits}@s.whatsapp.net`;
      }
    }
  }
  if (!jid) return null;

  const jids = new Set<string>([jid]);
  const profileAccount = matched?.account_id || (accountId && accountId !== 'all' ? accountId : undefined);
  if (profileAccount) {
    const profileRows = db
      .prepare('SELECT jid, merged_jids FROM contact_profiles WHERE account_id = ?')
      .all(profileAccount) as Array<{ jid: string; merged_jids: string | null }>;
    for (const row of profileRows) {
      let merged: string[] = [];
      try {
        merged = JSON.parse(row.merged_jids || '[]') as string[];
      } catch {
        merged = [];
      }
      const all = [row.jid, ...merged];
      if (all.includes(jid)) {
        for (const entry of all) jids.add(entry);
      }
    }
  }

  return [...jids];
}

export function searchMessages(
  query: string,
  limit: number = 30,
  accountId?: string,
  filters: MessageSearchFilters = {}
): (ChatMessage & { chat_name: string | null; is_group: boolean })[] {
  const db = getDatabase();
  const trimmed = query.trim();
  if (!trimmed) return [];

  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (accountId && accountId !== 'all') {
    clauses.push('m.account_id = ?');
    params.push(accountId);
  }
  if (filters.chat !== undefined && filters.chat.trim() !== '') {
    const jids = resolveSearchChatJids(filters.chat, accountId);
    if (!jids || jids.length === 0) return [];
    clauses.push(`m.chat_jid IN (${jids.map(() => '?').join(',')})`);
    params.push(...jids);
  }
  if (filters.from_me !== undefined) {
    clauses.push('m.from_me = ?');
    params.push(filters.from_me ? 1 : 0);
  }
  if (filters.after !== undefined) {
    clauses.push('m.timestamp >= ?');
    params.push(parseSearchTimestamp(filters.after));
  }
  if (filters.before !== undefined) {
    clauses.push('m.timestamp <= ?');
    params.push(parseSearchTimestamp(filters.before));
  }
  if (filters.unanswered) {
    clauses.push('m.from_me = 0');
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM messages reply
      WHERE reply.account_id = m.account_id
        AND reply.chat_jid = m.chat_jid
        AND reply.from_me = 1
        AND (reply.timestamp > m.timestamp OR (reply.timestamp = m.timestamp AND reply.id > m.id))
    )`);
  }
  if (filters.has_media) {
    const mediaColumns = [
      'imageMessage',
      'videoMessage',
      'audioMessage',
      'documentMessage',
      'stickerMessage',
      'documentWithCaptionMessage',
    ];
    clauses.push(
      '(' + mediaColumns.map((column) => `m.raw_json LIKE '%"${column}"%'`).join(' OR ') + ')'
    );
  }

  const filterSql = clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '';
  const selectColumns = `
    m.*,
    c.name AS chat_name,
    CASE WHEN m.chat_jid LIKE '%@g.us' THEN 1 ELSE 0 END AS is_group
  `;
  const joins = `
    LEFT JOIN chats c ON m.chat_jid = c.jid AND m.account_id = c.account_id
  `;

  const ftsQuery = buildFts5Query(trimmed);
  let rows: FeedMessageRow[] | null = null;

  if (ftsQuery) {
    try {
      rows = db
        .prepare(`
          SELECT ${selectColumns}
          FROM messages_fts
          JOIN messages m ON m.rowid = messages_fts.rowid
          ${joins}
          WHERE messages_fts MATCH ?${filterSql}
          ORDER BY m.timestamp DESC
          LIMIT ?
        `)
        .all(ftsQuery, ...params, limit) as FeedMessageRow[];
    } catch {
      rows = null;
    }
  }

  if (rows === null) {
    // Fallback for a missing FTS table or a query with no searchable tokens.
    rows = db
      .prepare(`
        SELECT ${selectColumns}
        FROM messages m
        ${joins}
        WHERE (
          instr(LOWER(COALESCE(m.text, '')), LOWER(?)) > 0
          OR instr(LOWER(COALESCE(m.sender_name, '')), LOWER(?)) > 0
        )${filterSql}
        ORDER BY m.timestamp DESC
        LIMIT ?
      `)
      .all(trimmed, trimmed, ...params, limit) as FeedMessageRow[];
  }

  return rows.map((r) => ({
    ...r,
    is_group: Boolean(r.is_group),
  }));
}

export function updateContactName(jid: string, name: string, accountId?: string): void {
  const db = getDatabase();
  if (accountId && accountId !== 'all') {
    db.prepare('UPDATE chats SET name = ? WHERE jid = ? AND account_id = ?').run(name, jid, accountId);
  } else {
    db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(name, jid);
  }
}

export function updateMessageText(id: string, text: string, accountId?: string): void {
  const db = getDatabase();
  if (accountId && accountId !== 'all') {
    db.prepare('UPDATE messages SET text = ? WHERE id = ? AND account_id = ?').run(
      text,
      id,
      accountId
    );
  } else {
    db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, id);
  }
}
