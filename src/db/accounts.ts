import path from 'node:path';
import { resolvePaths } from '../config.js';
import type { AccountRow, WhatsAppAccount } from '../types.js';
import { getDatabase } from './connection.js';

function mapAccountRow(row: AccountRow): WhatsAppAccount {
  return {
    id: row.id,
    label: row.label,
    auth_dir: row.auth_dir,
    is_primary: Boolean(row.is_primary),
    phone_number: row.phone_number || null,
    user_name: row.user_name || null,
    user_jid: row.user_jid || null,
    created_at: Number(row.created_at) || Date.now(),
  };
}

export function listWhatsAppAccounts(): WhatsAppAccount[] {
  const db = getDatabase();
  const rows = db
    .prepare('SELECT * FROM whatsapp_accounts ORDER BY is_primary DESC, created_at ASC')
    .all() as AccountRow[];
  return rows.map(mapAccountRow);
}

export function getWhatsAppAccount(id: string): WhatsAppAccount | null {
  const db = getDatabase();
  const row = db
    .prepare('SELECT * FROM whatsapp_accounts WHERE id = ?')
    .get(id) as AccountRow | undefined;
  return row ? mapAccountRow(row) : null;
}

export function getPrimaryAccountId(): string {
  const db = getDatabase();
  const row = db
    .prepare('SELECT id FROM whatsapp_accounts ORDER BY is_primary DESC, created_at ASC LIMIT 1')
    .get() as { id: string } | undefined;
  return row?.id || 'default';
}

export function resolveAccountIdFromDb(identifier?: string | null): string {
  if (!identifier || !identifier.trim()) return getPrimaryAccountId();
  const trimmed = identifier.trim();
  if (trimmed.toLowerCase() === 'all') return 'all';

  const db = getDatabase();
  const byId = db
    .prepare('SELECT id FROM whatsapp_accounts WHERE LOWER(id) = LOWER(?)')
    .get(trimmed) as { id: string } | undefined;
  if (byId) return byId.id;

  const byLabel = db
    .prepare('SELECT id FROM whatsapp_accounts WHERE LOWER(label) = LOWER(?)')
    .get(trimmed) as { id: string } | undefined;
  if (byLabel) return byLabel.id;

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 4) {
    const byPhone = db
      .prepare('SELECT id FROM whatsapp_accounts WHERE phone_number LIKE ?')
      .get(`%${digits}%`) as { id: string } | undefined;
    if (byPhone) return byPhone.id;
  }

  return getPrimaryAccountId();
}

export function createAccountRecord(label: string, customId?: string): WhatsAppAccount {
  const db = getDatabase();
  const slug =
    (customId || label)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || `acc-${Date.now().toString(36)}`;

  let id = slug;
  let suffix = 2;
  while (getWhatsAppAccount(id)) {
    id = `${slug}-${suffix++}`;
  }

  const { storageDir } = resolvePaths();
  const authDir = path.join(storageDir, 'accounts', id, 'auth_info');
  const now = Date.now();
  db.prepare(`
    INSERT INTO whatsapp_accounts (id, label, auth_dir, is_primary, created_at)
    VALUES (?, ?, ?, 0, ?)
  `).run(id, label.trim() || id, authDir, now);

  return getWhatsAppAccount(id)!;
}

export function updateAccountRecord(
  id: string,
  patch: {
    label?: string;
    is_primary?: boolean;
    phone_number?: string | null;
    user_name?: string | null;
    user_jid?: string | null;
  }
): WhatsAppAccount | null {
  const db = getDatabase();
  const existing = getWhatsAppAccount(id);
  if (!existing) return null;

  db.transaction(() => {
    if (patch.is_primary) {
      db.prepare('UPDATE whatsapp_accounts SET is_primary = 0').run();
    }
    db.prepare(`
      UPDATE whatsapp_accounts
      SET label = ?,
          is_primary = ?,
          phone_number = ?,
          user_name = ?,
          user_jid = ?
      WHERE id = ?
    `).run(
      patch.label !== undefined ? patch.label.trim() || existing.label : existing.label,
      patch.is_primary !== undefined ? (patch.is_primary ? 1 : 0) : existing.is_primary ? 1 : 0,
      patch.phone_number !== undefined ? patch.phone_number : existing.phone_number,
      patch.user_name !== undefined ? patch.user_name : existing.user_name,
      patch.user_jid !== undefined ? patch.user_jid : existing.user_jid,
      id
    );
  })();

  return getWhatsAppAccount(id);
}

export function deleteAccountRecord(id: string): boolean {
  if (id === 'default') return false;
  const db = getDatabase();
  const res = db.prepare('DELETE FROM whatsapp_accounts WHERE id = ?').run(id);
  return res.changes > 0;
}
