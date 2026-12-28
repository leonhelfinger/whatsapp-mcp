import {
  getAlertCheckIntervalMs,
  getAlertWhatsAppAccount,
  getAlertWhatsAppTo,
  getInboundSilenceAlertHours,
  getPublicUrl,
  resolvePaths,
} from './config.js';
import { getHealthDiagnostics, type HealthWarning } from './health.js';
import { logger } from './logger.js';
import { listWhatsAppAccountStatuses, sendWhatsAppMessage } from './whatsapp/index.js';

let timer: NodeJS.Timeout | null = null;
let ticking = false;
const activeWarnings = new Set<string>();

export function healthWarningKey(warning: HealthWarning): string {
  return `${warning.code}:${warning.account_id || ''}`;
}

export function formatHealthAlert(warning: HealthWarning): string {
  const text = `⚠️ WhatsApp MCP: ${warning.message}`;
  if (warning.code === 'account_qr_ready') {
    return `${text}\nOpen ${getPublicUrl()}/profiles to re-pair the account.`;
  }
  return text;
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const targets = getAlertWhatsAppTo();
    if (targets.length === 0) return;

    const accounts = listWhatsAppAccountStatuses();
    const paths = resolvePaths();
    const diagnostics = getHealthDiagnostics({
      storageDir: paths.storageDir,
      dbPath: paths.dbPath,
      accounts,
      inboundSilenceHours: getInboundSilenceAlertHours(),
    });

    const currentKeys = new Set(diagnostics.warnings.map(healthWarningKey));
    for (const key of [...activeWarnings]) {
      if (!currentKeys.has(key)) activeWarnings.delete(key);
    }

    const newWarnings = diagnostics.warnings.filter(
      (warning) => !activeWarnings.has(healthWarningKey(warning))
    );
    if (newWarnings.length === 0) return;

    const preferred = getAlertWhatsAppAccount();
    const sender = preferred
      ? accounts.find((account) => account.accountId === preferred && account.connected)
      : accounts.find((account) => account.connected);
    if (!sender) {
      logger.warn('[health-alerts] Warnings pending, but no connected WhatsApp account can send them.');
      return;
    }

    for (const warning of newWarnings) {
      const key = healthWarningKey(warning);
      let delivered = true;
      for (const target of targets) {
        try {
          await sendWhatsAppMessage(target, formatHealthAlert(warning), sender.accountId);
        } catch (err) {
          delivered = false;
          logger.warn(
            { err, target, warning: warning.code },
            '[health-alerts] Failed to send WhatsApp health alert'
          );
        }
      }
      if (delivered) activeWarnings.add(key);
    }
  } catch (err) {
    logger.warn({ err }, '[health-alerts] Health alert check failed');
  } finally {
    ticking = false;
  }
}

export function startHealthAlertMonitor(): void {
  if (timer) return;
  if (getAlertWhatsAppTo().length === 0) {
    logger.info('[health-alerts] ALERT_WHATSAPP_TO is not set; WhatsApp health alerts are disabled.');
    return;
  }
  timer = setInterval(() => void tick(), getAlertCheckIntervalMs());
  timer.unref?.();
  void tick();
}

export function stopHealthAlertMonitor(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
