#!/usr/bin/env node
/**
 * Launch the read-only demo showcase with a seeded workspace.
 *
 *   npm run demo                 # builds, seeds data/demo if empty, starts the server
 *   DEMO_RESET=true npm run demo # wipe the demo storage and re-seed
 *   DEMO_PORT=8081 npm run demo
 *   DEMO_STORAGE_DIR=./data/demo2 npm run demo
 *
 * DEMO_MODE=true is set automatically. WhatsApp sockets, the outbox worker,
 * automation engine, webhook dispatcher and health-alert sender are disabled;
 * MCP tools are limited to the read scope and mutating /api requests return
 * 403. Seeded data lives in its own storage directory, never in production data
 * unless you point DEMO_STORAGE_DIR at it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

process.env.DEMO_MODE = 'true';
process.env.SKIP_WHATSAPP_INIT = 'true';
process.env.STORAGE_DIR =
  process.env.STORAGE_DIR || process.env.DEMO_STORAGE_DIR || path.join(root, 'data', 'demo');
if (!process.env.PORT) process.env.PORT = process.env.DEMO_PORT || '8080';
if (!process.env.PUBLIC_URL) process.env.PUBLIC_URL = `http://localhost:${process.env.PORT}`;
if (process.env.DEMO_RESET === 'true') process.env.DEMO_SEED_FORCE = 'true';

const distEntry = path.join(root, 'dist', 'index.js');
if (!fs.existsSync(distEntry)) {
  console.error('dist/index.js not found. Run `npm run build` first (npm run demo does this).');
  process.exit(1);
}

console.log('WhatsApp MCP demo mode (read-only showcase)');
console.log(`  Profiles CRM: http://localhost:${process.env.PORT}/profiles`);
console.log(`  MCP endpoint: http://localhost:${process.env.PORT}/mcp`);
console.log(`  Health:       http://localhost:${process.env.PORT}/health`);
console.log(`  Demo storage: ${process.env.STORAGE_DIR}`);
console.log('  Reset data:   DEMO_RESET=true npm run demo');
console.log('  MCP keys:     not required for the public read-only demo (all tools limited to read scope)');
console.log('');

await import(distEntry);
