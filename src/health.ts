import fs from 'node:fs';
import { getDatabase } from './db/index.js';
import type { WhatsAppStatus } from './types.js';

export type HealthWarningCode =
  | 'account_qr_ready'
  | 'inbound_silence'
  | 'storage_unavailable'
  | 'database_unavailable';

export interface HealthWarning {
  code: HealthWarningCode;
  message: string;
  account_id?: string;
}

export interface HealthDiagnostics {
  storage: {
    accessible: boolean;
    free_bytes: number | null;
    total_bytes: number | null;
  };
  last_message_at: string | null;
  last_inbound_message_at: string | null;
  seconds_since_last_message: number | null;
  seconds_since_last_inbound: number | null;
  last_connection_event_at: string | null;
  accounts_needing_qr: string[];
  warnings: HealthWarning[];
}

let lastConnectionEventAt: number | null = null;

/** Record the last time Baileys reported a connection or QR state change. */
export function noteConnectionEvent(at: number = Date.now()): void {
  lastConnectionEventAt = at;
}

export function getLastConnectionEventAt(): number | null {
  return lastConnectionEventAt;
}

function isoOrNull(timestamp: number | null): string | null {
  return timestamp === null ? null : new Date(timestamp).toISOString();
}

function secondsSince(timestamp: number | null, now: number): number | null {
  return timestamp === null ? null : Math.max(0, Math.floor((now - timestamp) / 1000));
}

export interface HealthDiagnosticsInput {
  storageDir: string;
  dbPath: string;
  accounts: WhatsAppStatus[];
  now?: number;
  inboundSilenceHours?: number;
}

/**
 * Build the operational health snapshot used by /health and alerting.
 * All values are best-effort: a missing disk must still produce a response.
 */
export function getHealthDiagnostics(input: HealthDiagnosticsInput): HealthDiagnostics {
  const now = input.now ?? Date.now();
  const warnings: HealthWarning[] = [];
  let storageAccessible = true;
  let freeBytes: number | null = null;
  let totalBytes: number | null = null;

  try {
    fs.accessSync(input.storageDir, fs.constants.R_OK | fs.constants.W_OK);
    fs.accessSync(input.dbPath, fs.constants.R_OK);
    const stats = fs.statfsSync(input.storageDir);
    freeBytes = Number(stats.bavail) * Number(stats.bsize);
    totalBytes = Number(stats.blocks) * Number(stats.bsize);
  } catch (err) {
    storageAccessible = false;
    warnings.push({
      code: 'storage_unavailable',
      message: `Storage is not accessible: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  let lastMessageAt: number | null = null;
  let lastInboundMessageAt: number | null = null;
  try {
    const row = getDatabase()
      .prepare(
        `SELECT
          MAX(timestamp) AS last_message_at,
          MAX(CASE WHEN from_me = 0 THEN timestamp END) AS last_inbound_message_at
         FROM messages`
      )
      .get() as { last_message_at: number | null; last_inbound_message_at: number | null };
    lastMessageAt = row.last_message_at ?? null;
    lastInboundMessageAt = row.last_inbound_message_at ?? null;
  } catch (err) {
    warnings.push({
      code: 'database_unavailable',
      message: `Message database is unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const accountsNeedingQr = input.accounts
    .filter((account) => account.state === 'qr_ready' || Boolean(account.qrCode))
    .map((account) => account.accountId || 'default');

  for (const account of input.accounts) {
    if (account.state === 'qr_ready' || account.qrCode) {
      warnings.push({
        code: 'account_qr_ready',
        account_id: account.accountId || 'default',
        message: `Account "${account.label || account.accountId || 'default'}" needs QR pairing.`,
      });
    }
  }

  const inboundSilenceHours = input.inboundSilenceHours ?? 0;
  if (
    inboundSilenceHours > 0 &&
    lastInboundMessageAt !== null &&
    now - lastInboundMessageAt > inboundSilenceHours * 60 * 60 * 1000
  ) {
    warnings.push({
      code: 'inbound_silence',
      message: `No inbound WhatsApp message for more than ${inboundSilenceHours} hours.`,
    });
  }

  return {
    storage: {
      accessible: storageAccessible,
      free_bytes: freeBytes,
      total_bytes: totalBytes,
    },
    last_message_at: isoOrNull(lastMessageAt),
    last_inbound_message_at: isoOrNull(lastInboundMessageAt),
    seconds_since_last_message: secondsSince(lastMessageAt, now),
    seconds_since_last_inbound: secondsSince(lastInboundMessageAt, now),
    last_connection_event_at: isoOrNull(lastConnectionEventAt),
    accounts_needing_qr: accountsNeedingQr,
    warnings,
  };
}
