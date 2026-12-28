import crypto from 'node:crypto';
import { getApiKey, getCrmPassword } from '../config.js';
import { getDatabase } from '../db/index.js';
import { isApiAuthRequired } from '../api-keys.js';

/**
 * Browser CRM credentials.
 *
 * Precedence:
 *   1. CRM_PASSWORD (dedicated, operator-managed env var)
 *   2. API_KEY (legacy browser-login fallback)
 *   3. Password created in the browser on first run, stored in app_meta
 *
 * The browser-created password is hashed with scrypt, never stored in clear
 * text. A change in password changes the HMAC session key, so old cookies
 * become invalid automatically.
 */

const META_KEY = 'crm_password_v1';
const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

export const CRM_PASSWORD_MIN_LENGTH = 8;
export const CRM_PASSWORD_MAX_LENGTH = 256;

interface StoredCredential {
  v: 1;
  salt: string;
  hash: string;
  createdAt: number;
}

export interface SetCrmPasswordResult {
  ok: boolean;
  error?: string;
}

/** Existing env-managed auth: CRM_PASSWORD first, then API_KEY fallback. */
function getEnvCredential(): string {
  return getCrmPassword() || getApiKey();
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a, 'utf8').digest();
  const right = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function readStoredCredential(): StoredCredential | null {
  try {
    const db = getDatabase();
    const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(META_KEY) as
      | { value: string }
      | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as Partial<StoredCredential>;
    if (parsed.v !== 1 || typeof parsed.salt !== 'string' || typeof parsed.hash !== 'string') return null;
    if (parsed.salt.length < 16 || parsed.hash.length < 32) return null;
    return { v: 1, salt: parsed.salt, hash: parsed.hash, createdAt: Number(parsed.createdAt) || 0 };
  } catch {
    return null;
  }
}

function writeStoredCredential(credential: StoredCredential): void {
  const db = getDatabase();
  db.prepare(
    'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(META_KEY, JSON.stringify(credential));
}

function hashPassword(password: string, saltHex: string): Buffer {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), SCRYPT_KEYLEN, SCRYPT_OPTIONS);
}

/** Whether a browser Auth Wall should be shown. */
export function isCrmAuthRequired(): boolean {
  if (getEnvCredential()) return true;
  // Scoped API_KEYS protect the API/MCP surface. Keep browser auth required
  // too, so a public /profiles cannot be claimed by a first visitor while the
  // server is protected by API keys. Set CRM_PASSWORD to allow browser login.
  if (isApiAuthRequired()) return true;
  return readStoredCredential() !== null;
}

/** Whether first-run password setup is available (no env secret and no stored password). */
export function isCrmSetupRequired(): boolean {
  return !isCrmAuthRequired();
}

/**
 * Secret material used to sign/verify browser session cookies. It is never
 * displayed or written to cookies; changing the password rotates it.
 */
export function getCrmSessionSecret(): string {
  const envCredential = getEnvCredential();
  if (envCredential) return envCredential;
  const stored = readStoredCredential();
  return stored ? 'stored-crm-password-v1:' + stored.salt + ':' + stored.hash : '';
}

/** Verify a candidate password against env credentials or the stored scrypt hash. */
export function verifyCrmPassword(candidate: string): boolean {
  if (!candidate) return false;
  const envCredential = getEnvCredential();
  if (envCredential) return constantTimeStringEqual(candidate, envCredential);
  const stored = readStoredCredential();
  if (!stored) return false;
  try {
    const expected = Buffer.from(stored.hash, 'hex');
    const actual = hashPassword(candidate, stored.salt);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/**
 * First-run password creation. Only available while no env credential and no
 * stored password exist; once set, subsequent calls are rejected.
 */
export function setCrmPassword(password: string): SetCrmPasswordResult {
  if (isCrmAuthRequired()) {
    return { ok: false, error: 'A workspace password is already configured. Sign in instead.' };
  }
  if (typeof password !== 'string' || password.length < CRM_PASSWORD_MIN_LENGTH) {
    return { ok: false, error: 'Password must be at least ' + CRM_PASSWORD_MIN_LENGTH + ' characters.' };
  }
  if (password.length > CRM_PASSWORD_MAX_LENGTH) {
    return { ok: false, error: 'Password must be at most ' + CRM_PASSWORD_MAX_LENGTH + ' characters.' };
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt).toString('hex');
  writeStoredCredential({ v: 1, salt, hash, createdAt: Date.now() });
  return { ok: true };
}
