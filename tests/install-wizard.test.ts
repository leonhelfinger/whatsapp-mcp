import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'scripts', 'install.mjs');

function runInstaller(args: string[]) {
  return spawnSync(process.execPath, [installer, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

function parseEnv(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) values[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return values;
}

describe('install wizard (offline --env-only mode)', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-install-wizard-'));
    fs.copyFileSync(path.join(root, '.env.example'), path.join(tmpDir, '.env.example'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('shows help and rejects unknown options', () => {
    const help = runInstaller(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /WhatsApp MCP installer/);
    assert.match(help.stdout, /--env-only/);
    assert.match(help.stdout, /--force/);

    const bad = runInstaller(['--bogus-option']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Unknown option/);
  });

  it('generates .env with scoped keys, keeps it on rerun and backs it up with --force', () => {
    const first = runInstaller(['--env-only', '--dir', tmpDir, '--port', '9090']);
    assert.equal(first.status, 0, first.stderr);
    const envPath = path.join(tmpDir, '.env');
    const content = fs.readFileSync(envPath, 'utf8');
    const env = parseEnv(content);
    assert.equal(env.PORT, '9090');
    assert.equal(env.PUBLIC_URL, 'http://localhost:9090');
    assert.equal(env.API_KEY, '');
    assert.ok((env.CRM_PASSWORD || '').length >= 16);
    assert.equal(env.SKIP_WHATSAPP_INIT, 'false');

    const entries = (env.API_KEYS || '').split(';').filter(Boolean);
    assert.equal(entries.length, 3);
    const parsed = entries.map((entry) => {
      const [label, scopes, ...tokenParts] = entry.split(':');
      return { label, scopes: scopes.split(','), token: tokenParts.join(':') };
    });
    assert.deepEqual(parsed.map((entry) => entry.label), ['reader', 'assistant', 'operator']);
    assert.deepEqual(parsed[0].scopes, ['read']);
    assert.deepEqual(parsed[1].scopes, ['read', 'draft', 'send']);
    assert.deepEqual(parsed[2].scopes, ['read', 'draft', 'send', 'admin']);
    for (const entry of parsed) {
      assert.match(entry.token, /^[a-f0-9]{48}$/);
    }
    assert.equal(new Set(parsed.map((entry) => entry.token)).size, 3);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    }

    // Re-run without --force keeps the file and its credentials untouched.
    const second = runInstaller(['--env-only', '--dir', tmpDir, '--port', '9091']);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Keeping existing/);
    assert.equal(fs.readFileSync(envPath, 'utf8'), content);
    assert.match(second.stderr, /existing \.env has PORT=9090/);

    // --force backs up the old file and generates new credentials.
    const forced = runInstaller(['--env-only', '--dir', tmpDir, '--port', '9092', '--force']);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stdout, /backed up to/);
    const backups = fs.readdirSync(tmpDir).filter((name) => name.startsWith('.env.bak-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf8'), content);
    const regenerated = parseEnv(fs.readFileSync(envPath, 'utf8'));
    assert.equal(regenerated.PORT, '9092');
    assert.notEqual(regenerated.CRM_PASSWORD, env.CRM_PASSWORD);
    assert.notEqual(regenerated.API_KEYS, env.API_KEYS);
  });

  it('reports a clear error when the target directory is not a checkout', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-install-empty-'));
    try {
      const result = runInstaller(['--env-only', '--dir', emptyDir]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Could not find .*\.env\.example/);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
