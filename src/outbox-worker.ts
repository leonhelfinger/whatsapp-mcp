import { logger } from './logger.js';
import { emitAppEvent } from './events.js';
import { maybeRecordHealthSnapshot } from './analytics.js';
import { recordOutboundAudit } from './outbound-controls.js';
import { markOutboundDraftFailed, markOutboundDraftSent } from './outbound-drafts.js';
import {
  claimOutboxItem,
  dueOutboxItems,
  getOutboxPollIntervalMs,
  isOutboxWorkerEnabled,
  isPermanentOutboxError,
  markOutboxFailed,
  markOutboxRetry,
  markOutboxSent,
  outboxBackoffMs,
  recoverStuckOutbox,
  rescheduleOutbox,
} from './outbound-outbox.js';
import { markProfileRefreshedAfterReply } from './profiles/index.js';
import {
  getQuietHoursConfig,
  isQuietAt,
  nextAllowedSendTime,
  type QuietHoursConfig,
} from './quiet-hours.js';
import { refreshReminders } from './reminders.js';
import {
  sendWhatsAppMedia,
  sendWhatsAppMessage,
  type SendWhatsAppMediaInput,
  type SendWhatsAppMediaResult,
  type OutboundMediaType,
} from './whatsapp/index.js';

export interface ProcessOutboxOptions {
  now?: number;
  maxItems?: number;
  sendText?: typeof sendWhatsAppMessage;
  sendMedia?: (input: SendWhatsAppMediaInput) => Promise<SendWhatsAppMediaResult>;
  quietConfig?: QuietHoursConfig;
}

export type OutboxAttemptOutcome =
  | { outbox_id: string; outcome: 'sent'; message_id: string; account_id: string }
  | { outbox_id: string; outcome: 'retried'; attempts: number; retry_in_ms: number; error: string }
  | { outbox_id: string; outcome: 'failed'; attempts: number; error: string; permanent: boolean }
  | { outbox_id: string; outcome: 'deferred'; next_attempt_at: number }
  | { outbox_id: string; outcome: 'skipped'; reason: string };

export interface ProcessOutboxResult {
  processed: number;
  sent: number;
  retried: number;
  failed: number;
  deferred: number;
  attempts: OutboxAttemptOutcome[];
}

/**
 * Deliver due outbox items once. Safe to call repeatedly; items are claimed
 * atomically before sending. Tests can inject fake senders and a fixed clock.
 */
export async function processOutboxOnce(
  options: ProcessOutboxOptions = {}
): Promise<ProcessOutboxResult> {
  const now = options.now ?? Date.now();
  const quietConfig = options.quietConfig ?? getQuietHoursConfig();
  const sendText = options.sendText ?? sendWhatsAppMessage;
  const sendMedia =
    options.sendMedia ??
    ((input: SendWhatsAppMediaInput) => sendWhatsAppMedia(input));
  const due = dueOutboxItems(now, options.maxItems ?? 20);
  const result: ProcessOutboxResult = {
    processed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    deferred: 0,
    attempts: [],
  };

  for (const item of due) {
    if (isQuietAt(now, quietConfig)) {
      const nextAllowed = nextAllowedSendTime(now, quietConfig);
      rescheduleOutbox(item.id, nextAllowed, now);
      result.attempts.push({
        outbox_id: item.id,
        outcome: 'deferred',
        next_attempt_at: nextAllowed,
      });
      result.deferred += 1;
      continue;
    }

    if (!claimOutboxItem(item.id, now)) continue;
    result.processed += 1;

    try {
      if (item.kind === 'text') {
        const sent = await sendText(
          item.recipient_jid || item.recipient,
          item.body || '',
          item.account_id,
          item.reply_to_message_id || undefined
        );
        markOutboxSent(item.id, {
          accountId: sent.accountId,
          messageId: sent.messageId,
          now,
        });
        if (item.draft_id) {
          try {
            markOutboundDraftSent(item.draft_id, {
              accountId: sent.accountId,
              messageId: sent.messageId,
              finalBody: item.body ?? '',
              now,
            });
          } catch (err) {
            logger.warn({ err, draft_id: item.draft_id }, '[outbox] Could not mark draft sent');
          }
        }
        recordOutboundAudit({
          accountId: sent.accountId,
          tool: 'outbox_delivery',
          status: 'sent',
          recipientJid: sent.recipient,
          messageId: sent.messageId,
          detail: `outbox ${item.id}${item.reason ? ` (${item.reason})` : ''}: ${(item.body || '').slice(0, 160)}`,
          authLabel: item.created_by,
        });
        try {
          markProfileRefreshedAfterReply(sent.accountId, sent.recipient);
        } catch (err) {
          logger.warn({ err }, '[outbox] Failed to refresh profile after queued reply');
        }
        result.attempts.push({
          outbox_id: item.id,
          outcome: 'sent',
          message_id: sent.messageId,
          account_id: sent.accountId,
        });
        emitAppEvent('outbox.sent', {
          account_id: sent.accountId,
          chat_jid: sent.recipient,
          data: {
            outbox_id: item.id,
            message_id: sent.messageId,
            reason: item.reason,
            draft_id: item.draft_id,
            kind: item.kind,
          },
        });
        result.sent += 1;
        continue;
      }

      if (!item.source || !item.media_type) {
        throw new Error('Media outbox item is missing its source or media_type.');
      }
      const sent = await sendMedia({
        recipientIdentifier: item.recipient_jid || item.recipient,
        mediaType: item.media_type as OutboundMediaType,
        source: item.source,
        caption: item.body ?? undefined,
        fileName: item.file_name ?? undefined,
        mimetype: item.mimetype ?? undefined,
        ptt: item.ptt || undefined,
        replyToMessageId: item.reply_to_message_id ?? undefined,
        accountIdentifier: item.account_id,
      });
      markOutboxSent(item.id, {
        accountId: sent.accountId,
        messageId: sent.messageId,
        now,
      });
      if (item.draft_id) {
        try {
          markOutboundDraftSent(item.draft_id, {
            accountId: sent.accountId,
            messageId: sent.messageId,
            finalBody: item.body ?? '',
            now,
          });
        } catch (err) {
          logger.warn({ err, draft_id: item.draft_id }, '[outbox] Could not mark draft sent');
        }
      }
      recordOutboundAudit({
        accountId: sent.accountId,
        tool: 'outbox_delivery',
        status: 'sent',
        recipientJid: sent.recipient,
        messageId: sent.messageId,
        detail: `outbox ${item.id}${item.reason ? ` (${item.reason})` : ''}: [${sent.mediaType}] ${sent.fileName}`,
        authLabel: item.created_by,
      });
      try {
        markProfileRefreshedAfterReply(sent.accountId, sent.recipient);
      } catch (err) {
        logger.warn({ err }, '[outbox] Failed to refresh profile after queued media reply');
      }
      result.attempts.push({
        outbox_id: item.id,
        outcome: 'sent',
        message_id: sent.messageId,
        account_id: sent.accountId,
      });
      emitAppEvent('outbox.sent', {
        account_id: sent.accountId,
        chat_jid: sent.recipient,
        data: {
          outbox_id: item.id,
          message_id: sent.messageId,
          reason: item.reason,
          draft_id: item.draft_id,
          kind: item.kind,
        },
      });
      result.sent += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const attempts = item.attempts + 1;
      const permanent = isPermanentOutboxError(message);
      if (permanent || attempts >= item.max_attempts) {
        markOutboxFailed(item.id, { attempts, error: message, now });
        if (item.draft_id) {
          try {
            markOutboundDraftFailed(item.draft_id, message, now);
          } catch (draftErr) {
            logger.warn({ err: draftErr, draft_id: item.draft_id }, '[outbox] Could not mark draft failed');
          }
        }
        recordOutboundAudit({
          accountId: item.account_id,
          tool: 'outbox_delivery',
          status: /opted out/i.test(message) ? 'blocked' : 'failed',
          recipientJid: item.recipient_jid,
          detail: `outbox ${item.id} attempt ${attempts}/${item.max_attempts}: ${message}`,
          authLabel: item.created_by,
        });
        result.attempts.push({
          outbox_id: item.id,
          outcome: 'failed',
          attempts,
          error: message,
          permanent,
        });
        emitAppEvent('outbox.failed', {
          account_id: item.account_id,
          chat_jid: item.recipient_jid,
          data: {
            outbox_id: item.id,
            attempts,
            error: message,
            permanent,
            reason: item.reason,
            draft_id: item.draft_id,
          },
        });
        result.failed += 1;
        continue;
      }

      const delay = outboxBackoffMs(attempts);
      const nextAttemptAt = nextAllowedSendTime(now + delay, quietConfig);
      markOutboxRetry(item.id, {
        attempts,
        nextAttemptAt,
        error: message,
        now,
      });
      result.attempts.push({
        outbox_id: item.id,
        outcome: 'retried',
        attempts,
        retry_in_ms: Math.max(0, nextAttemptAt - now),
        error: message,
      });
      result.retried += 1;
    }
  }

  return result;
}

export interface WorkerTickResult {
  remindersSatisfied: number;
  remindersDue: number;
  outbox: ProcessOutboxResult;
  healthSnapshotRecorded: boolean;
}

/** One worker pass: update reminder states, then deliver due outbox items. */
export async function runWorkerTick(
  options: ProcessOutboxOptions = {}
): Promise<WorkerTickResult> {
  const now = options.now ?? Date.now();
  const reminders = refreshReminders(now);
  const outbox = await processOutboxOnce({ ...options, now });
  let healthSnapshotRecorded = false;
  try {
    healthSnapshotRecorded = maybeRecordHealthSnapshot(now);
  } catch (err) {
    logger.warn({ err }, '[health] Could not record health snapshot');
  }
  return {
    remindersSatisfied: reminders.satisfied,
    remindersDue: reminders.due,
    outbox,
    healthSnapshotRecorded,
  };
}

let workerTimer: ReturnType<typeof setInterval> | null = null;
let workerStartupTimer: ReturnType<typeof setTimeout> | null = null;
let workerRunning = false;

export function startOutboxWorker(): void {
  if (!isOutboxWorkerEnabled()) {
    logger.info('[outbox] OUTBOX_ENABLED is off; retry/scheduled delivery worker not started');
    return;
  }
  if (workerTimer) return;

  const recovered = recoverStuckOutbox();
  if (recovered > 0) {
    logger.warn({ recovered }, '[outbox] Recovered items left sending by a previous process');
  }

  const tick = async () => {
    if (workerRunning) return;
    workerRunning = true;
    try {
      const result = await runWorkerTick();
      if (
        result.outbox.processed > 0 ||
        result.outbox.deferred > 0 ||
        result.remindersDue > 0 ||
        result.remindersSatisfied > 0
      ) {
        logger.info(
          {
            sent: result.outbox.sent,
            retried: result.outbox.retried,
            failed: result.outbox.failed,
            deferred: result.outbox.deferred,
            reminders_due: result.remindersDue,
            reminders_satisfied: result.remindersSatisfied,
          },
          '[outbox] worker tick'
        );
      }
    } catch (err) {
      logger.error({ err }, '[outbox] Worker tick failed');
    } finally {
      workerRunning = false;
    }
  };

  const intervalMs = getOutboxPollIntervalMs();
  workerTimer = setInterval(() => {
    void tick();
  }, intervalMs);
  workerTimer.unref?.();
  workerStartupTimer = setTimeout(() => {
    void tick();
  }, 2_000);
  workerStartupTimer.unref?.();
  logger.info({ interval_ms: intervalMs }, '[outbox] Delivery worker started');
}

export function stopOutboxWorker(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  if (workerStartupTimer) {
    clearTimeout(workerStartupTimer);
    workerStartupTimer = null;
  }
}
