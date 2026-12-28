#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const args = process.argv.slice(2);
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--db') {
    i += 1;
  } else if (!args[i].startsWith('--')) {
    positional.push(args[i]);
  }
}
const backupArg = positional[0];
const confirmed = args.includes('--confirm');

if (!backupArg || !confirmed) {
  console.error(
    'Usage: node scripts/restore-db.mjs <backup.db> --confirm [--db <target.db>]\n' +
      'Stop whatsapp-mcp.service before restoring a live database.'
  );
  process.exit(1);
}

const backupPath = path.resolve(backupArg);
if (!fs.existsSync(backupPath)) {
  console.error(`Backup not found: ${backupPath}`);
  process.exit(1);
}

const target =
  path.resolve(arg('--db') || process.env.DB_PATH ||
    path.join(process.env.STORAGE_DIR || 'data', 'db', 'whatsapp.db'));

const check = new Database(backupPath, { readonly: true, fileMustExist: true });
let integrity;
let backupMessages;
try {
  integrity = check.pragma('integrity_check');
  backupMessages = check.prepare('SELECT COUNT(*) AS count FROM messages').get().count;
  if (!Array.isArray(integrity) || Object.values(integrity[0])[0] !== 'ok') {
    console.error('Backup failed integrity_check; refusing to restore.');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const safety = target.replace(/\.db$/i, '') + `.pre-restore-${stamp}.db`;
    const current = new Database(target);
    try {
      await current.backup(safety);
    } finally {
      current.close();
    }
    console.error(`Current database saved as ${safety}`);
  }

  await check.backup(target);
  console.log(JSON.stringify({ ok: true, restored: target, messages: backupMessages }, null, 2));
} finally {
  check.close();
}
