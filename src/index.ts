import { ensureDirectories, getBackfillLimit, isWhatsAppInitSkipped } from './config.js';
import {
  cleanupAndRecoverRealPhoneNumbers,
  cleanupCorruptedChatNames,
  closeDatabase,
  getDatabase,
} from './db/index.js';
import { backfillTopProfiles } from './profiles/index.js';
import { startServer } from './server.js';
import { initAllWhatsAppAccounts, shutdownAllWhatsAppAccounts } from './whatsapp/index.js';

async function main() {
  console.log('[main] Starting WhatsApp MCP server...');
  ensureDirectories();
  getDatabase();
  startServer();

  setImmediate(() => {
    try {
      cleanupCorruptedChatNames();
      cleanupAndRecoverRealPhoneNumbers();
      backfillTopProfiles(getBackfillLimit());
    } catch (err) {
      console.warn('[main] Startup cleanup/backfill warning:', err);
    }
  });

  if (!isWhatsAppInitSkipped()) {
    try {
      await initAllWhatsAppAccounts();
    } catch (err) {
      console.error('[main] Error initializing WhatsApp accounts:', err);
    }
  } else {
    console.log('[main] SKIP_WHATSAPP_INIT is set; skipping WhatsApp socket connections.');
  }

  const shutdown = () => {
    console.log('\n[main] Shutting down gracefully...');
    shutdownAllWhatsAppAccounts();
    closeDatabase();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[main] Unhandled startup exception:', err);
  process.exit(1);
});
