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
  return parseInt(process.env.PORT || '8080', 10);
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
  if (fs.existsSync('/mnt/cloud/whatsapp-mcp')) {
    return '/mnt/cloud/whatsapp-mcp';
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

export function isWhatsAppInitSkipped(): boolean {
  const val = (process.env.SKIP_WHATSAPP_INIT || '').trim().toLowerCase();
  return val === 'true' || val === '1';
}

export const PORT = getPort();
export const HOST = getHost();
export const STORAGE_DIR = getStorageDir();
export const AUTH_DIR = resolvePaths(STORAGE_DIR).authDir;
export const DB_DIR = resolvePaths(STORAGE_DIR).dbDir;
export const LOGS_DIR = resolvePaths(STORAGE_DIR).logsDir;
export const MEDIA_DIR = resolvePaths(STORAGE_DIR).mediaDir;
export const DB_PATH = resolvePaths(STORAGE_DIR).dbPath;
