#!/usr/bin/env node
/**
 * One-command installer for WhatsApp MCP.
 *
 * Usage:
 *   node scripts/install.mjs                # auto: Docker Compose if available, else Node
 *   node scripts/install.mjs --compose      # force Docker Compose
 *   node scripts/install.mjs --node         # force local Node.js (npm ci, build, start)
 *   node scripts/install.mjs --no-start     # prepare .env and data dir only
 *   node scripts/install.mjs --env-only     # only write .env (no start/install)
 *   node scripts/install.mjs --dir <path>   # install from/into another checkout
 *   node scripts/install.mjs --port 8080 --force
 *
 * What it does:
 *  1. Creates `.env` from `.env.example` with fresh scoped API keys and a CRM
 *     password (existing `.env` is kept unless `--force`; a backup is written).
 *  2. Prepares the data directory.
 *  3. Starts the service (Docker Compose or detached Node process).
 *  4. Waits for /health and runs `scripts/smoke.mjs` with the admin key.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultDir = path.resolve(scriptDir, '..');

function parseArgs(argv) {
  const options = {
    dir: defaultDir,
    mode: 'auto',
    port: undefined,
    force: false,
    start: true,
    envOnly: false,
    reinstall: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--compose':
      case '--docker':
        options.mode = 'compose';
        break;
      case '--node':
        options.mode = 'node';
        break;
      case '--no-start':
        options.start = false;
        break;
      case '--env-only':
        options.envOnly = true;
        options.start = false;
        break;
      case '--force':
        options.force = true;
        break;
      case '--reinstall':
        options.reinstall = true;
        break;
      case '--dir': {
        const value = argv[++index];
        if (!value) throw new Error('--dir needs a path');
        options.dir = path.resolve(value);
        break;
      }
      case '--port': {
        const value = Number(argv[++index]);
        if (!Number.isInteger(value) || value < 1 || value > 65535) {
          throw new Error('--port must be an integer between 1 and 65535');
        }
        options.port = value;
        break;
      }
      default:
        throw new Error(`Unknown option: ${arg} (try --help)`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`WhatsApp MCP installer

  node scripts/install.mjs [options]

Options:
  --compose, --docker   Use Docker Compose (build + start + health + smoke)
  --node                Use local Node.js (npm ci, build, detached start)
  --no-start            Prepare .env and data dir, do not start the service
  --env-only            Only create .env (useful for Ansible/CI/tests)
  --dir <path>          Install from/into this checkout (default: repo root)
  --port <port>         Host port (default: existing .env PORT or 8080)
  --force               Replace an existing .env (a timestamped backup is kept)
  --reinstall           Run npm ci even if node_modules exists (--node mode)
  --help, -h            Show this help

Generated credentials (scoped API_KEYS + CRM_PASSWORD) are written to .env
with mode 600. Read them with: grep -E '^(API_KEYS|CRM_PASSWORD)=' .env

Docs: docs/INSTALL.md, docs/ACCESS_CONTROL.md, docs/DEMO_MODE.md`);
}

function randomSecret(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

function setEnvValue(content, key, value) {
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  if (pattern.test(content)) return content.replace(pattern, `${key}=${value}`);
  return `${content.replace(/\s*$/, '')}\n${key}=${value}\n`;
}

function parseEnvContent(content) {
  const values = {};
  for (const line of String(content || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function findAdminToken(env) {
  const rawKeys = env.API_KEYS || '';
  for (const entry of rawKeys.split(/[;\n]+/)) {
    const parts = entry.trim().split(':');
    if (parts.length < 3) continue;
    const label = parts[0];
    const scopes = parts[1].split(',').map((scope) => scope.trim());
    const token = parts.slice(2).join(':').trim();
    if (token && (scopes.includes('admin') || label === 'operator')) return token;
  }
  return env.API_KEY || '';
}

function envWithGeneratedSecrets(template, port) {
  let content = template;
  content = setEnvValue(content, 'PORT', String(port));
  content = setEnvValue(content, 'PUBLIC_URL', `http://localhost:${port}`);
  content = setEnvValue(content, 'API_KEY', '');
  content = setEnvValue(
    content,
    'API_KEYS',
    [
      `reader:read:${randomSecret()}`,
      `assistant:read,draft,send:${randomSecret()}`,
      `operator:read,draft,send,admin:${randomSecret()}`,
    ].join(';')
  );
  content = setEnvValue(content, 'CRM_PASSWORD', crypto.randomBytes(18).toString('base64url'));
  content = setEnvValue(content, 'SKIP_WHATSAPP_INIT', 'false');
  return content;
}

function commandExists(command) {
  const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
  return result.status === 0;
}

function dockerAvailable() {
  if (!commandExists('docker')) return false;
  const info = spawnSync('docker', ['info'], { stdio: 'ignore' });
  return info.status === 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(port, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/health`;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const body = await response.json();
        if (body && body.status === 'online') return body;
      }
    } catch {
      // keep waiting
    }
    await sleep(1500);
  }
  return null;
}

function runSmoke(dir, port, apiKey) {
  const args = [path.join(dir, 'scripts', 'smoke.mjs'), '--base-url', `http://127.0.0.1:${port}`];
  if (apiKey) args.push('--api-key', apiKey);
  const result = spawnSync(process.execPath, args, {
    cwd: dir,
    stdio: 'inherit',
    env: process.env,
  });
  return result.status === 0;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (options.help) {
    printHelp();
    return;
  }

  const dir = options.dir;
  const envExamplePath = path.join(dir, '.env.example');
  const envPath = path.join(dir, '.env');
  if (!fs.existsSync(envExamplePath)) {
    console.error(`Could not find ${envExamplePath}. Run the installer from a WhatsApp MCP checkout or pass --dir.`);
    process.exit(1);
  }
  let existingContent = null;
  try {
    existingContent = fs.readFileSync(envPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const existingEnv = parseEnvContent(existingContent || '');
  const port = options.port ?? (Number(existingEnv.PORT) || 8080);
  const envExisted = existingContent !== null;

  if (!envExisted || options.force) {
    if (existingContent !== null && options.force) {
      const backup = `${envPath}.bak-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
      fs.writeFileSync(backup, existingContent, { mode: 0o600, flag: 'wx' });
      try {
        fs.chmodSync(backup, 0o600);
      } catch {
        // best effort on filesystems without chmod
      }
      console.log(`Existing .env backed up to ${backup}`);
    }
    const template = fs.readFileSync(envExamplePath, 'utf8');
    fs.writeFileSync(envPath, envWithGeneratedSecrets(template, port), { mode: 0o600 });
    try {
      fs.chmodSync(envPath, 0o600);
    } catch {
      // best effort on filesystems without chmod
    }
    console.log(`Created ${envPath} with fresh scoped API keys and a CRM password (mode 600).`);
  } else {
    console.log(`Keeping existing ${envPath} (use --force to regenerate credentials).`);
    if (options.port && existingEnv.PORT && Number(existingEnv.PORT) !== options.port) {
      console.warn(`Note: existing .env has PORT=${existingEnv.PORT}; --port ${options.port} affects health checks only.`);
    }
  }

  const env =
    envExisted && !options.force
      ? existingEnv
      : parseEnvContent(fs.readFileSync(envPath, 'utf8'));
  const adminToken = findAdminToken(env);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    console.warn(`Node.js ${process.versions.node} detected; this project requires Node.js 20 or 22.`);
  }

  // Prepare the data directory for the container user (uid 1000) when using Compose.
  const storageDirRaw = env.STORAGE_DIR || './data';
  const isAbsoluteStorage = path.isAbsolute(storageDirRaw);
  const dataDir = isAbsoluteStorage ? storageDirRaw : path.join(dir, storageDirRaw);
  if (!options.envOnly) {
    fs.mkdirSync(dataDir, { recursive: true });
    if (process.getuid && process.getuid() === 0 && options.mode !== 'node') {
      try {
        fs.chownSync(dataDir, 1000, 1000);
      } catch {
        // ignore on filesystems that do not support chown
      }
    } else if (process.getuid && process.getuid() !== 1000 && options.mode !== 'node') {
      console.warn(
        `Note: the container runs as uid 1000. If it cannot write to ${dataDir}, run the installer with sudo or chown 1000:1000 ${dataDir}.`
      );
    }
  }

  if (options.envOnly || !options.start) {
    console.log('\nNext steps:');
    console.log(`  Credentials:  grep -E '^(API_KEYS|CRM_PASSWORD)=' ${envPath}`);
    console.log(`  Profiles UI:  http://localhost:${port}/profiles (log in with CRM_PASSWORD)`);
    console.log(`  MCP endpoint: http://localhost:${port}/mcp (Authorization: Bearer <assistant key>)`);
    console.log('  Start with:   docker compose up -d --build   or   npm ci && npm run build && npm start');
    return;
  }

  let mode = options.mode;
  if (mode === 'auto') mode = dockerAvailable() ? 'compose' : 'node';
  if (mode === 'compose' && !dockerAvailable()) {
    console.error('Docker is not available. Install Docker or run with --node.');
    process.exit(1);
  }

  console.log(`\nStarting WhatsApp MCP via ${mode === 'compose' ? 'Docker Compose' : 'Node.js'} on port ${port}...`);

  if (mode === 'compose') {
    const composeFile = path.join(dir, 'docker-compose.yml');
    if (!fs.existsSync(composeFile)) {
      console.error(`Could not find ${composeFile}.`);
      process.exit(1);
    }
    // The container runs as uid 1000; make the bind-mounted data dir writable.
    if (process.getuid && process.getuid() === 0) {
      fs.chownSync(dataDir, 1000, 1000);
    }
    const up = spawnSync('docker', ['compose', 'up', '-d', '--build'], {
      cwd: dir,
      stdio: 'inherit',
      env: process.env,
    });
    if (up.status !== 0) {
      console.error('docker compose up failed.');
      process.exit(up.status ?? 1);
    }
    const health = await waitForHealth(port, 180_000);
    if (!health) {
      console.error('The service did not become healthy in time. Recent logs:');
      spawnSync('docker', ['compose', 'logs', '--no-color', '--tail', '80'], {
        cwd: dir,
        stdio: 'inherit',
      });
      process.exit(1);
    }
    if (!runSmoke(dir, port, adminToken)) {
      console.error('Smoke test failed. Recent logs:');
      spawnSync('docker', ['compose', 'logs', '--no-color', '--tail', '80'], {
        cwd: dir,
        stdio: 'inherit',
      });
      process.exit(1);
    }
  } else {
    const needsInstall = options.reinstall || !fs.existsSync(path.join(dir, 'node_modules'));
    if (needsInstall) {
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const install = spawnSync(npm, ['ci', '--no-audit', '--no-fund'], {
        cwd: dir,
        stdio: 'inherit',
        env: process.env,
      });
      if (install.status !== 0) {
        console.error('npm ci failed.');
        process.exit(install.status ?? 1);
      }
    }
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const build = spawnSync(npm, ['run', 'build'], {
      cwd: dir,
      stdio: 'inherit',
      env: process.env,
    });
    if (build.status !== 0) {
      console.error('npm run build failed.');
      process.exit(build.status ?? 1);
    }
    const logsDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, 'server.log');
    const logFd = fs.openSync(logPath, 'a');
    const child = spawn(process.execPath, ['dist/index.js'], {
      cwd: dir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        ...env,
      },
    });
    child.unref();
    fs.writeFileSync(path.join(dir, '.whatsapp-mcp.pid'), `${child.pid}\n`);
    const health = await waitForHealth(port, 60_000);
    if (!health) {
      console.error(`The service did not become healthy in time. Check ${logPath}.`);
      process.exit(1);
    }
    if (!runSmoke(dir, port, adminToken)) {
      console.error(`Smoke test failed. Check ${logPath}.`);
      process.exit(1);
    }
    console.log(`Started in the background (pid ${child.pid}); logs: ${logPath}`);
  }

  console.log('\nWhatsApp MCP is running and the smoke test passed.');
  console.log(`  Profiles CRM: http://localhost:${port}/profiles`);
  console.log(`  MCP endpoint: http://localhost:${port}/mcp`);
  console.log(`  Health:       http://localhost:${port}/health`);
  console.log(`  Credentials:  grep -E '^(API_KEYS|CRM_PASSWORD)=' ${envPath}`);
  console.log('\nNext: open the CRM, sign in with CRM_PASSWORD, and pair a number via QR pairing.');
  console.log('Scoped key reference: docs/ACCESS_CONTROL.md · Drafts/approvals: docs/DRAFTS.md · Demo mode: docs/DEMO_MODE.md');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
