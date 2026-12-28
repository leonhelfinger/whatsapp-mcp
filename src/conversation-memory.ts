import { getDatabase } from './db/index.js';

export interface ConversationMemory {
  id: number;
  account_id: string;
  chat_jid: string;
  note: string;
  tags: string[];
  created_at: number;
  updated_at: number;
}

interface ConversationMemoryRow extends Omit<ConversationMemory, 'tags'> {
  tags: string;
}

function rowToMemory(row: ConversationMemoryRow): ConversationMemory {
  let tags: string[] = [];
  try {
    tags = JSON.parse(row.tags || '[]') as string[];
    if (!Array.isArray(tags)) tags = [];
  } catch {
    tags = [];
  }
  return { ...row, tags };
}

export function saveConversationMemory(
  accountId: string,
  chatJid: string,
  note: string,
  tags: string[] = []
): ConversationMemory {
  const db = getDatabase();
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO conversation_memories (account_id, chat_jid, note, tags, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(accountId, chatJid, note, JSON.stringify(tags), now, now);
  const row = db
    .prepare('SELECT * FROM conversation_memories WHERE id = ?')
    .get(Number(result.lastInsertRowid)) as ConversationMemoryRow;
  return rowToMemory(row);
}

export function listConversationMemories(
  accountId?: string,
  chatJid?: string,
  limit: number = 50
): ConversationMemory[] {
  const db = getDatabase();
  const capped = Math.max(1, Math.min(limit, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (accountId && accountId !== 'all') {
    clauses.push('account_id = ?');
    params.push(accountId);
  }
  if (chatJid) {
    clauses.push('chat_jid = ?');
    params.push(chatJid);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT * FROM conversation_memories
       ${where}
       ORDER BY updated_at DESC, id DESC LIMIT ?`
    )
    .all(...params, capped) as ConversationMemoryRow[];
  return rows.map(rowToMemory);
}
