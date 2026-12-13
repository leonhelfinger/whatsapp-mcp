import type { ChatMessage, ChatRow, ChatSummary, MessageRow } from '../types.js';
import { getDatabase } from './connection.js';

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
    INSERT OR REPLACE INTO messages (
      id, account_id, chat_jid, sender_jid, sender_name, phone_number,
      text, timestamp, from_me, is_read, raw_json
    ) VALUES (
      @id, @account_id, @chat_jid, @sender_jid, @sender_name, @phone_number,
      @text, @timestamp, @from_me, @is_read, @raw_json
    )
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
    INSERT OR REPLACE INTO messages (
      id, account_id, chat_jid, sender_jid, sender_name, phone_number,
      text, timestamp, from_me, is_read, raw_json
    ) VALUES (
      @id, @account_id, @chat_jid, @sender_jid, @sender_name, @phone_number,
      @text, @timestamp, @from_me, @is_read, @raw_json
    )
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
        console.warn('[db] Skipping malformed message in batch:', err);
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
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const updateStmt = db.prepare(`UPDATE messages SET is_read = 1 WHERE id IN (${placeholders})`);

    const transaction = db.transaction(() => {
      updateStmt.run(...ids);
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

export function searchMessages(
  query: string,
  limit: number = 30,
  accountId?: string
): (ChatMessage & { chat_name: string | null; is_group: boolean })[] {
  const db = getDatabase();
  const searchPattern = `%${query.trim()}%`;
  const useFilter = Boolean(accountId && accountId !== 'all');
  const acctSql = useFilter ? ' AND m.account_id = ?' : '';
  const acctParams = useFilter ? [accountId!] : [];

  const rows = db
    .prepare(`
      SELECT
        m.*,
        c.name as chat_name,
        CASE WHEN m.chat_jid LIKE '%@g.us' THEN 1 ELSE 0 END as is_group
      FROM messages m
      LEFT JOIN chats c ON m.chat_jid = c.jid AND m.account_id = c.account_id
      WHERE (LOWER(m.text) LIKE LOWER(?)
         OR LOWER(m.sender_name) LIKE LOWER(?))${acctSql}
      ORDER BY m.timestamp DESC
      LIMIT ?
    `)
    .all(searchPattern, searchPattern, ...acctParams, limit) as FeedMessageRow[];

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

export function updateMessageText(id: string, text: string): void {
  const db = getDatabase();
  db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, id);
}
