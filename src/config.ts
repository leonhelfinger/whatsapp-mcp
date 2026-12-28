import fs from 'node:fs';
import path from 'node:path';

export interface StoragePaths {
  storageDir: string;
  authDir: string;
  dbDir: string;
  logsDir: string;
  mediaDir: string;
  dbPath: string;
}

export function getPort(): number {
  const port = Number.parseInt(process.env.PORT || '8080', 10);
  return Number.isFinite(port) && port >= 0 && port <= 65535 ? port : 8080;
}

export function getHost(): string {
  return process.env.HOST || '0.0.0.0';
}

export function getPublicUrl(): string {
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  return `http://localhost:${getPort()}`;
}

export function getStorageDir(): string {
  if (process.env.STORAGE_DIR?.trim()) {
    return path.resolve(process.env.STORAGE_DIR.trim());
  }
  return path.resolve(process.cwd(), 'data');
}

export function resolvePaths(baseDir?: string): StoragePaths {
  const storageDir = baseDir ? path.resolve(baseDir) : getStorageDir();
  const dbDir = path.join(storageDir, 'db');
  return {
    storageDir,
    authDir: path.join(storageDir, 'auth_info'),
    dbDir,
    logsDir: path.join(storageDir, 'logs'),
    mediaDir: path.join(storageDir, 'media'),
    dbPath: path.join(dbDir, 'whatsapp.db'),
  };
}

export function ensureDirectories(baseDir?: string): StoragePaths {
  const paths = resolvePaths(baseDir);
  for (const dir of [paths.storageDir, paths.authDir, paths.dbDir, paths.logsDir, paths.mediaDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  return paths;
}

export function getApiKey(): string {
  return (process.env.API_KEY || '').trim();
}

/** Dedicated password for the browser CRM UI. Falls back to API_KEY for login. */
export function getCrmPassword(): string {
  return (process.env.CRM_PASSWORD || '').trim();
}

/** Password accepted by the browser login form: CRM_PASSWORD, else API_KEY. */
export function getCrmAuthPassword(): string {
  return getCrmPassword() || getApiKey();
}

export function isCrmAuthRequired(): boolean {
  return Boolean(getCrmPassword() || getApiKey());
}

/** Signed browser session lifetime. Default: 7 days. */
export function getCrmSessionTtlMs(): number {
  const raw = process.env.CRM_SESSION_TTL_MS;
  if (!raw || raw.trim() === '') return 7 * 24 * 60 * 60 * 1000;
  const ttl = Number.parseInt(raw, 10);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : 7 * 24 * 60 * 60 * 1000;
}

export function isLocalPublicUrl(): boolean {
  try {
    const host = new URL(getPublicUrl()).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

export function getOwnerNames(): string[] {
  const raw = process.env.OWNER_NAMES || 'Me';
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.some((n) => n.toLowerCase() === 'me')) {
    list.push('Me');
  }
  return list;
}

export function getOwnerPhones(): string[] {
  const raw = process.env.OWNER_PHONES || '';
  return raw
    .split(',')
    .map((s) => s.replace(/\D/g, ''))
    .filter(Boolean);
}

export function getLogLevel(): string {
  return (process.env.LOG_LEVEL || 'warn').trim();
}

export function getBackfillLimit(): number {
  const n = parseInt(process.env.BACKFILL_LIMIT || '100', 10);
  return Number.isFinite(n) && n > 0 ? n : 100;
}

/** WhatsApp numbers that receive operational alerts. Empty disables alert delivery. */
export function getAlertWhatsAppTo(): string[] {
  return (process.env.ALERT_WHATSAPP_TO || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

/** WhatsApp account used to send alerts. Empty means the first connected account. */
export function getAlertWhatsAppAccount(): string | null {
  const account = (process.env.ALERT_WHATSAPP_ACCOUNT || '').trim();
  return account || null;
}

/** How often health warnings are evaluated for WhatsApp delivery. */
export function getAlertCheckIntervalMs(): number {
  const parsed = Number.parseInt(process.env.ALERT_CHECK_INTERVAL_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 60_000;
  return Math.max(5_000, parsed);
}

/**
 * Raise a warning when no inbound message has arrived for this many hours.
 * Set to 0 to disable the check.
 */
export function getInboundSilenceAlertHours(): number {
  const raw = process.env.INBOUND_SILENCE_ALERT_HOURS;
  if (raw === undefined || raw.trim() === '') return 24;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 24;
}

/** Read-only showcase mode: no WhatsApp sockets, no outbound writes, MCP read scope only. */
export function isDemoMode(): boolean {
  const val = (process.env.DEMO_MODE || '').trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'on' || val === 'yes' || val === 'demo';
}

/** Re-seed the demo workspace from scratch (only meaningful with DEMO_MODE=true). */
export function isDemoSeedForced(): boolean {
  const val = (process.env.DEMO_SEED_FORCE || '').trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'on' || val === 'yes';
}

export function isWhatsAppInitSkipped(): boolean {
  if (isDemoMode()) return true;
  const val = (process.env.SKIP_WHATSAPP_INIT || '').trim().toLowerCase();
  return val === 'true' || val === '1';
}

/**
 * Allowed browser origins for CORS. Unset means same-origin only (no CORS
 * headers). Comma-separated values allow specific origins; "*" allows any.
 */
export function getCorsOrigin(): string[] | '*' | false {
  const raw = (process.env.CORS_ORIGIN || '').trim();
  if (!raw) return false;
  const origins = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (origins.includes('*')) return '*';
  return origins.length > 0 ? origins : false;
}

/** Optional external static site directory. Unset means no static site is served. */
export function getStaticSiteDir(): string | null {
  const raw = process.env.STATIC_SITE_DIR?.trim();
  return raw ? path.resolve(raw) : null;
}

/** How long an idle Streamable HTTP MCP session stays in memory. Default: 30 minutes. */
export function getMcpSessionTtlMs(): number {
  const ttl = Number.parseInt(process.env.MCP_SESSION_TTL_MS || '', 10);
  return Number.isFinite(ttl) && ttl >= 1000 ? ttl : 30 * 60 * 1000;
}

/** Requests per minute, per client IP. Default 120; 0 disables rate limiting. */
export function getRateLimitRpm(): number {
  const raw = process.env.RATE_LIMIT_RPM;
  if (raw === undefined || raw.trim() === '') return 120;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 120;
}

export const PORT = getPort();
export const HOST = getHost();
export const STORAGE_DIR = getStorageDir();
export const AUTH_DIR = resolvePaths(STORAGE_DIR).authDir;
export const DB_DIR = resolvePaths(STORAGE_DIR).dbDir;
export const LOGS_DIR = resolvePaths(STORAGE_DIR).logsDir;
export const MEDIA_DIR = resolvePaths(STORAGE_DIR).mediaDir;
export const DB_PATH = resolvePaths(STORAGE_DIR).dbPath;
