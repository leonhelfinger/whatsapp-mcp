import { getDatabase } from './db/index.js';

export type OutboundAuditStatus =
  | 'sent'
  | 'blocked'
  | 'failed'
  | 'drafted'
  | 'queued'
  | 'deferred';
export type MessageDeliveryState = 'unknown' | 'sent' | 'delivered' | 'read' | 'failed';

export interface OutboundAuditEntry {
  id: number;
  created_at: number;
  account_id: string;
  tool: string;
  status: OutboundAuditStatus;
  recipient_jid: string | null;
  message_id: string | null;
  detail: string | null;
  auth_label: string | null;
}

export interface OutboundAuditInput {
  accountId: string;
  tool: string;
  status: OutboundAuditStatus;
  recipientJid?: string | null;
  messageId?: string | null;
  detail?: string | null;
  authLabel?: string | null;
}

/** Append an outbound action to the local audit trail. */
export function recordOutboundAudit(input: OutboundAuditInput): void {
  getDatabase()
    .prepare(
      `INSERT INTO outbound_audit
       (created_at, account_id, tool, status, recipient_jid, message_id, detail, auth_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Date.now(),
      input.accountId,
      input.tool,
      input.status,
      input.recipientJid ?? null,
      input.messageId ?? null,
      input.detail ? input.detail.slice(0, 1000) : null,
      input.authLabel ?? null
    );
}

export function listOutboundAudit(limit: number = 50, accountId?: string): OutboundAuditEntry[] {
  const db = getDatabase();
  const capped = Math.max(1, Math.min(limit, 200));
  if (accountId && accountId !== 'all') {
    return db
      .prepare(
        'SELECT * FROM outbound_audit WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
      )
      .all(accountId, capped) as OutboundAuditEntry[];
  }
  return db
    .prepare('SELECT * FROM outbound_audit ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(capped) as OutboundAuditEntry[];
}

export function setOutboundOptOut(accountId: string, jid: string, reason?: string): void {
  getDatabase()
    .prepare(
      `INSERT INTO outbound_optouts (account_id, jid, reason, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, jid) DO UPDATE SET
         reason = excluded.reason,
         created_at = excluded.created_at`
    )
    .run(accountId, jid, reason ?? null, Date.now());
}

export function clearOutboundOptOut(accountId: string, jid: string): boolean {
  const result = getDatabase()
    .prepare('DELETE FROM outbound_optouts WHERE account_id = ? AND jid = ?')
    .run(accountId, jid);
  return result.changes > 0;
}

export function isOutboundOptedOut(accountId: string, jid: string): boolean {
  const row = getDatabase()
    .prepare(
      `SELECT 1 AS hit FROM outbound_optouts
       WHERE jid = ? AND (account_id = ? OR account_id = '*')
       LIMIT 1`
    )
    .get(jid, accountId) as { hit: number } | undefined;
  return Boolean(row);
}

export function listOutboundOptOuts(accountId?: string): Array<{
  account_id: string;
  jid: string;
  reason: string | null;
  created_at: number;
}> {
  const db = getDatabase();
  if (accountId && accountId !== 'all') {
    return db
      .prepare('SELECT * FROM outbound_optouts WHERE account_id = ? ORDER BY created_at DESC')
      .all(accountId) as Array<{
      account_id: string;
      jid: string;
      reason: string | null;
      created_at: number;
    }>;
  }
  return db
    .prepare('SELECT * FROM outbound_optouts ORDER BY created_at DESC')
    .all() as Array<{
    account_id: string;
    jid: string;
    reason: string | null;
    created_at: number;
  }>;
}

/** Map Baileys / proto.WebMessageInfo.Status numbers to readable delivery states. */
export function deliveryStateFromBaileysStatus(status: number | null | undefined): MessageDeliveryState {
  switch (status) {
    case 2:
      return 'sent';
    case 3:
      return 'delivered';
    case 4:
    case 5:
      return 'read';
    case 0:
      return 'failed';
    default:
      return 'unknown';
  }
}

export function recordMessageDeliveryState(
  accountId: string,
  messageId: string,
  state: MessageDeliveryState
): void {
  if (!messageId || state === 'unknown') return;
  const db = getDatabase();
  const current = db
    .prepare('SELECT state FROM message_delivery WHERE account_id = ? AND message_id = ?')
    .get(accountId, messageId) as { state: MessageDeliveryState } | undefined;

  const rank: Record<MessageDeliveryState, number> = {
    unknown: 0,
    failed: 1,
    sent: 2,
    delivered: 3,
    read: 4,
  };
  if (current && rank[state] <= rank[current.state] && state !== 'failed') return;

  db.prepare(
    `INSERT INTO message_delivery (account_id, message_id, state, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, message_id) DO UPDATE SET
       state = excluded.state,
       updated_at = excluded.updated_at`
  ).run(accountId, messageId, state, Date.now());
}

export function getMessageDeliveryState(
  accountId: string,
  messageId: string
): MessageDeliveryState | null {
  const row = getDatabase()
    .prepare('SELECT state FROM message_delivery WHERE account_id = ? AND message_id = ?')
    .get(accountId, messageId) as { state: MessageDeliveryState } | undefined;
  return row?.state ?? null;
}
