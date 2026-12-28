import { ensureDirectories, getBackfillLimit, isWhatsAppInitSkipped } from './config.js';
import {
  cleanupAndRecoverRealPhoneNumbers,
  cleanupCorruptedChatNames,
  closeDatabase,
  getDatabase,
} from './db/index.js';
import { backfillTopProfiles } from './profiles/index.js';
import { startServer } from './server.js';
import { startHealthAlertMonitor, stopHealthAlertMonitor } from './health-alerts.js';
import { startOutboxWorker, stopOutboxWorker } from './outbox-worker.js';
import { initEventBridge } from './events.js';
import { initAutomationEngine } from './automations.js';
import { initPushSubscriptions } from './push-subscriptions.js';
import { startWebhookDispatcher, stopWebhookDispatcher } from './webhooks.js';
import { initAllWhatsAppAccounts, shutdownAllWhatsAppAccounts } from './whatsapp/index.js';

import { logger } from './logger.js';
async function main() {
  logger.info('[main] Starting WhatsApp MCP server...');
  ensureDirectories();
  getDatabase();
  startServer();

  setImmediate(() => {
    try {
      cleanupCorruptedChatNames();
      cleanupAndRecoverRealPhoneNumbers();
      backfillTopProfiles(getBackfillLimit());
    } catch (err) {
      logger.warn({ err: err }, '[main] Startup cleanup/backfill warning:');
    }
  });

  if (!isWhatsAppInitSkipped()) {
    try {
      await initAllWhatsAppAccounts();
    } catch (err) {
      logger.error({ err: err }, '[main] Error initializing WhatsApp accounts:');
    }
  } else {
    logger.info('[main] SKIP_WHATSAPP_INIT is set; skipping WhatsApp socket connections.');
  }

  startHealthAlertMonitor();
  startOutboxWorker();
  initEventBridge();
  initAutomationEngine();
  initPushSubscriptions();
  startWebhookDispatcher();

  const shutdown = () => {
    logger.info('\n[main] Shutting down gracefully...');
    stopHealthAlertMonitor();
    stopOutboxWorker();
    stopWebhookDispatcher();
    shutdownAllWhatsAppAccounts();
    closeDatabase();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error({ err: err }, '[main] Unhandled startup exception:');
  process.exit(1);
});
