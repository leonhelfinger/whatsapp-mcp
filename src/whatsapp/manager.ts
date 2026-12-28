import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  downloadMediaMessage,
  type WASocket,
  type proto,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDirectories, getPublicUrl, resolvePaths } from '../config.js';
import {
  saveMessage,
  saveMessagesBatch,
  normalizePhoneNumber,
  updateContactName,
  upsertChatRecord,
  getDatabase,
  listRecentChats,
  updateMessageText,
  listWhatsAppAccounts,
  getWhatsAppAccount,
  resolveAccountIdFromDb,
  createAccountRecord,
  updateAccountRecord,
  deleteAccountRecord,
  findChat,
  getMessageById,
} from '../db/index.js';
import { logger } from '../logger.js';
import type { WhatsAppStatus, ChatMessage, WhatsAppAccount } from '../types.js';
import {
  notifyNewMessageForProfiling,
  emitLiveMessageEvent,
  emitAccountUpdatedEvent,
} from '../profiles/index.js';
import {
  extractMessageText,
  extractPhoneNumberFromJid,
  extractRealPhoneFromMessageKey,
  type MessageKeyLike,
} from './parser.js';
import { buildReactionKey, normalizeReactionEmoji } from './reaction.js';
import {
  buildOutboundMediaContent,
  loadOutboundMedia,
  type OutboundMediaType,
} from './outbound-media.js';
import { resolveQuotedMessage } from './quoted.js';
import { WHATSAPP_SOCKET_OPTIONS } from './socket-options.js';
import { noteConnectionEvent } from '../health.js';
import {
  deliveryStateFromBaileysStatus,
  isOutboundOptedOut,
  recordMessageDeliveryState,
} from '../outbound-controls.js';

export interface AccountRuntime {
  accountId: string;
  sock: WASocket | null;
  currentQr: string | null;
  status: WhatsAppStatus;
  reconnectTimer: NodeJS.Timeout | null;
  groupSyncInterval: NodeJS.Timeout | null;
  stopped: boolean;
}

const runtimes = new Map<string, AccountRuntime>();

function makeDefaultStatus(acct?: WhatsAppAccount | null, fallbackId: string = 'default'): WhatsAppStatus {
  return {
    accountId: acct?.id || fallbackId,
    label: acct?.label || 'Primary',
    isPrimary: Boolean(acct?.is_primary),
    connected: false,
    state: 'close',
    userJid: acct?.user_jid || null,
    userName: acct?.user_name || null,
    phoneNumber: acct?.phone_number || null,
    qrCode: null,
    lastConnectedTime: null,
  };
}

export function getWhatsAppStatus(accountIdentifier?: string): WhatsAppStatus {
  const accountId = resolveAccountIdFromDb(accountIdentifier);
  const acct = getWhatsAppAccount(accountId);
  const rt = runtimes.get(accountId);
  if (!rt) {
    return makeDefaultStatus(acct, accountId);
  }
  return {
    ...rt.status,
    accountId,
    label: acct?.label || rt.status.label || 'Primary',
    isPrimary: Boolean(acct?.is_primary),
    qrCode: rt.currentQr,
  };
}

export function listWhatsAppAccountStatuses(): WhatsAppStatus[] {
  const accounts = listWhatsAppAccounts();
  return accounts.map((acct) => {
    const rt = runtimes.get(acct.id);
    if (!rt) {
      return makeDefaultStatus(acct, acct.id);
    }
    return {
      ...rt.status,
      accountId: acct.id,
      label: acct.label,
      isPrimary: Boolean(acct.is_primary),
      phoneNumber: rt.status.phoneNumber || acct.phone_number || null,
      userName: rt.status.userName || acct.user_name || null,
      userJid: rt.status.userJid || acct.user_jid || null,
      lastConnectedTime: rt.status.lastConnectedTime || null,
      qrCode: rt.currentQr,
    };
  });
}

export function getCurrentQr(accountIdentifier?: string): string | null {
  const accountId = resolveAccountIdFromDb(accountIdentifier);
  return runtimes.get(accountId)?.currentQr || null;
}

function isCorruptAuthStateError(err: unknown): boolean {
  const candidate = err as { name?: unknown; message?: unknown } | null;
  const name = typeof candidate?.name === 'string' ? candidate.name : '';
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  return name === 'AuthFileCorruptError' || /auth file is corrupt|unexpected end of json|unexpected token/i.test(message);
}

export async function syncGroups(accountIdentifier?: string): Promise<number> {
  const accountId = resolveAccountIdFromDb(accountIdentifier);
  const rt = runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    logger.info(`[whatsapp:${accountId}] Cannot sync groups: socket is not connected.`);
    return 0;
  }

  try {
    logger.info(`[whatsapp:${accountId}] Fetching participating groups...`);
    const groups = await rt.sock.groupFetchAllParticipating();
    const groupEntries = Object.entries(groups);
    logger.info(`[whatsapp:${accountId}] Discovered ${groupEntries.length} participating groups.`);

    for (const [groupId, group] of groupEntries) {
      const creationMs = group.creation ? Number(group.creation) * 1000 : Date.now();
      upsertChatRecord(groupId, group.subject, null, creationMs, null, accountId);
    }

    return groupEntries.length;
  } catch (err) {
    logger.error({ err: err }, `[whatsapp:${accountId}] Failed to fetch participating groups:`);
    return 0;
  }
}

export async function requestChatHistory(
  identifier: string,
  count: number = 50,
  accountIdentifier?: string
): Promise<{
  success: boolean;
  message: string;
  chatJid?: string;
  has_anchor: boolean;
  oldest_msg_id?: string | null;
}> {
  const accountId = resolveAccountIdFromDb(accountIdentifier);
  const rt = runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    return {
      success: false,
      message: `WhatsApp account "${accountId}" is not currently connected.`,
      has_anchor: false,
    };
  }

  try {
    const chat = findChat(identifier, accountId);
    const targetJid = chat ? chat.jid : normalizePhoneNumber(identifier, accountId).jid;

    if (
      !targetJid.includes('@g.us') &&
      !targetJid.includes('@s.whatsapp.net') &&
      !targetJid.includes('@lid')
    ) {
      return {
        success: false,
        message: `Could not resolve "${identifier}" to a valid WhatsApp contact or group JID.`,
        has_anchor: false,
      };
    }

    const db = getDatabase();
    const oldest = db
      .prepare(
        'SELECT id, from_me, timestamp FROM messages WHERE chat_jid = ? AND account_id = ? ORDER BY timestamp ASC LIMIT 1'
      )
      .get(targetJid, accountId) as { id: string; from_me: number; timestamp: number } | undefined;

    const oldestKey: proto.IMessageKey = {
      remoteJid: targetJid,
      fromMe: oldest ? Boolean(oldest.from_me) : false,
      id: oldest ? oldest.id : undefined,
    };
    const oldestTimestamp = oldest?.timestamp
      ? Number(oldest.timestamp)
      : chat?.last_active_time
      ? Number(chat.last_active_time)
      : Date.now();

    logger.info(
      `[whatsapp:${accountId}] Requesting ${count} historical messages for ${targetJid} (anchor: ${oldest?.id || 'none'})`
    );
    await rt.sock.fetchMessageHistory(count, oldestKey, oldestTimestamp);

    const hasAnchor = Boolean(oldest?.id);
    const note = hasAnchor
      ? 'Anchored to earliest message in database. Paginating backwards.'
      : 'Initial history request sent. Older messages will sync after primary device processes the request.';

    return {
      success: true,
      message: `Historical message request for "${chat?.name || targetJid}" sent to primary device. ${note}`,
      chatJid: targetJid,
      has_anchor: hasAnchor,
      oldest_msg_id: oldest?.id || null,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: err }, `[whatsapp:${accountId}] requestChatHistory error for ${identifier}:`);
    return {
      success: false,
      message: `Failed to request history: ${msg}`,
      has_anchor: false,
    };
  }
}

export async function syncAllChatsHistory(
  countPerChat: number = 20,
  accountIdentifier?: string
): Promise<{
  success: boolean;
  total_chats: number;
  synced_count: number;
  message: string;
}> {
  const accountId = resolveAccountIdFromDb(accountIdentifier);
  const rt = runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    return {
      success: false,
      total_chats: 0,
      synced_count: 0,
      message: `WhatsApp account "${accountId}" is not connected.`,
    };
  }

  const chats = listRecentChats(100, accountId);
  let synced = 0;

  for (const c of chats) {
    try {
      await requestChatHistory(c.jid, countPerChat, accountId);
      synced++;
      await new Promise((r) => setTimeout(r, 250));
    } catch {
      // Continue syncing remaining chats
    }
  }

  return {
    success: true,
    total_chats: chats.length,
    synced_count: synced,
    message: `Dispatched on-demand history sync requests for ${synced} chats on account "${accountId}".`,
  };
}

export async function downloadAndSaveMedia(messageId: string, accountIdentifier?: string): Promise<{
  success: boolean;
  filePath?: string;
  mimetype?: string;
  fileSize?: number;
  fileName?: string;
  mediaUrl?: string;
  error?: string;
}> {
  const accountFilter =
    accountIdentifier && accountIdentifier.trim().toLowerCase() !== 'all'
      ? resolveAccountIdFromDb(accountIdentifier)
      : undefined;
  const row = getMessageById(messageId, accountFilter);
  if (!row || !row.raw_json) {
    return { success: false, error: 'Message not found in database' };
  }

  try {
    const rawMsg = JSON.parse(row.raw_json) as proto.IWebMessageInfo;
    const content = normalizeMessageContent(rawMsg.message) || rawMsg.message;
    if (!content) {
      return { success: false, error: 'No message content in raw record' };
    }

    let ext = 'bin';
    let mimetype = 'application/octet-stream';
    let filename = `${messageId}.bin`;

    if (content.imageMessage) {
      mimetype = content.imageMessage.mimetype || 'image/jpeg';
      ext = mimetype.includes('png') ? 'png' : 'jpg';
      filename = `${messageId}.${ext}`;
    } else if (content.videoMessage) {
      mimetype = content.videoMessage.mimetype || 'video/mp4';
      filename = `${messageId}.mp4`;
    } else if (content.audioMessage) {
      mimetype = content.audioMessage.mimetype || 'audio/ogg';
      ext = mimetype.includes('mp4') ? 'm4a' : 'ogg';
      filename = `${messageId}.${ext}`;
    } else if (content.documentMessage) {
      mimetype = content.documentMessage.mimetype || 'application/octet-stream';
      filename = path.basename(content.documentMessage.fileName || `${messageId}.bin`);
    } else if (content.stickerMessage) {
      mimetype = content.stickerMessage.mimetype || 'image/webp';
      filename = `${messageId}.webp`;
    } else {
      return { success: false, error: 'Message has no downloadable media attachments' };
    }

    const { mediaDir } = ensureDirectories();
    const targetPath = path.join(mediaDir, filename);
    const accountQuery = row.account_id
      ? `?account_id=${encodeURIComponent(row.account_id)}`
      : '';
    const mediaUrl = `${getPublicUrl()}/media/${encodeURIComponent(messageId)}${accountQuery}`;

    if (fs.existsSync(targetPath)) {
      const stats = fs.statSync(targetPath);
      return {
        success: true,
        filePath: targetPath,
        mimetype,
        fileSize: stats.size,
        fileName: filename,
        mediaUrl,
      };
    }

    logger.info(`[whatsapp] Downloading media for message ${messageId}...`);
    const buffer = await downloadMediaMessage(rawMsg as never, 'buffer', {});
    fs.writeFileSync(targetPath, buffer);
    logger.info(`[whatsapp] Media saved: ${targetPath} (${buffer.length} bytes)`);

    return {
      success: true,
      filePath: targetPath,
      mimetype,
      fileSize: buffer.length,
      fileName: filename,
      mediaUrl,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err: err }, `[whatsapp] Failed to download media for ${messageId}:`);
    return { success: false, error: msg };
  }
}

const AVATAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const AVATAR_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000;
const avatarMissingCache = new Map<string, number>();

export async function getContactAvatarPath(
  jid: string,
  accountIdentifier?: string
): Promise<string | null> {
  if (!jid) return null;
  const accountId = resolveAccountIdFromDb(accountIdentifier);
  const { mediaDir } = resolvePaths();
  const avatarsDir = path.join(mediaDir, 'avatars');
  if (!fs.existsSync(avatarsDir)) {
    fs.mkdirSync(avatarsDir, { recursive: true });
  }

  const safeName = jid.replace(/[^a-zA-Z0-9._-]/g, '_');
  const targetPath = path.join(avatarsDir, `${safeName}.jpg`);

  try {
    if (fs.existsSync(targetPath)) {
      const stats = fs.statSync(targetPath);
      if (Date.now() - stats.mtimeMs < AVATAR_CACHE_TTL_MS && stats.size > 0) {
        return targetPath;
      }
    }
  } catch {
    // Ignore stat failures
  }

  const cacheKey = `${accountId}:${jid}`;
  const missingUntil = avatarMissingCache.get(cacheKey);
  if (missingUntil && Date.now() < missingUntil) {
    return fs.existsSync(targetPath) ? targetPath : null;
  }

  let rt = runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    for (const candidate of runtimes.values()) {
      if (candidate.sock && candidate.status.connected) {
        rt = candidate;
        break;
      }
    }
  }

  if (!rt?.sock || !rt.status.connected) {
    return fs.existsSync(targetPath) ? targetPath : null;
  }

  try {
    let url: string | undefined;
    try {
      url = await rt.sock.profilePictureUrl(jid, 'image', 5000);
    } catch {
      try {
        url = await rt.sock.profilePictureUrl(jid, 'preview', 5000);
      } catch {
        url = undefined;
      }
    }

    if (!url) {
      avatarMissingCache.set(cacheKey, Date.now() + AVATAR_NEGATIVE_TTL_MS);
      return fs.existsSync(targetPath) ? targetPath : null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        avatarMissingCache.set(cacheKey, Date.now() + AVATAR_NEGATIVE_TTL_MS);
        return fs.existsSync(targetPath) ? targetPath : null;
      }
      const arrBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length > 0) {
        fs.writeFileSync(targetPath, buf);
        avatarMissingCache.delete(cacheKey);
        return targetPath;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    avatarMissingCache.set(cacheKey, Date.now() + AVATAR_NEGATIVE_TTL_MS);
  }

  return fs.existsSync(targetPath) ? targetPath : null;
}

export function reparseStoredMessages(accountId?: string): number {
  const db = getDatabase();
  const rows = accountId
    ? (db
        .prepare(
          'SELECT id, account_id, raw_json FROM messages WHERE account_id = ? AND raw_json IS NOT NULL'
        )
        .all(accountId) as Array<{ id: string; account_id: string; raw_json: string }>)
    : (db
        .prepare('SELECT id, account_id, raw_json FROM messages WHERE raw_json IS NOT NULL')
        .all() as Array<{ id: string; account_id: string; raw_json: string }>);
  let updated = 0;
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.raw_json) as { message?: proto.IMessage };
      const text = extractMessageText(parsed.message);
      if (text) {
        updateMessageText(r.id, text, r.account_id);
        updated++;
      }
    } catch {
      // Skip malformed rows
    }
  }
  return updated;
}

function stopAccountRuntime(accountId: string, markStopped: boolean = true): void {
  const rt = runtimes.get(accountId);
  if (!rt) return;
  if (markStopped) rt.stopped = true;
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }
  if (rt.groupSyncInterval) {
    clearInterval(rt.groupSyncInterval);
    rt.groupSyncInterval = null;
  }
  if (rt.sock) {
    try {
      rt.sock.end(undefined);
    } catch {
      // Ignore socket teardown error
    }
    rt.sock = null;
  }
}

export function shutdownAllWhatsAppAccounts(): void {
  for (const accountId of Array.from(runtimes.keys())) {
    stopAccountRuntime(accountId, true);
  }
  runtimes.clear();
}

export async function initWhatsAppAccount(accountId: string): Promise<WASocket | null> {
  const acct = getWhatsAppAccount(accountId);
  if (!acct) {
    logger.error(`[whatsapp] Account "${accountId}" not found in database.`);
    return null;
  }

  stopAccountRuntime(accountId, false);

  if (!fs.existsSync(acct.auth_dir)) {
    fs.mkdirSync(acct.auth_dir, { recursive: true });
  }

  const rt: AccountRuntime = {
    accountId,
    sock: null,
    currentQr: null,
    status: makeDefaultStatus(acct, accountId),
    reconnectTimer: null,
    groupSyncInterval: null,
    stopped: false,
  };
  rt.status.state = 'connecting';
  runtimes.set(accountId, rt);

  let authState;
  try {
    authState = await useMultiFileAuthState(acct.auth_dir);
  } catch (err) {
    if (!isCorruptAuthStateError(err)) throw err;
    const backupDir = acct.auth_dir.replace(/\/+$/, '') + `.corrupt-${Date.now()}`;
    fs.renameSync(acct.auth_dir, backupDir);
    fs.mkdirSync(acct.auth_dir, { recursive: true });
    logger.warn(
      { err: err, backupDir: backupDir },
      `[whatsapp:${accountId}] Auth state was unreadable; moved it aside. A new QR code will be generated for pairing.`
    );
    authState = await useMultiFileAuthState(acct.auth_dir);
  }
  const { state, saveCreds } = authState;
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info(`[whatsapp:${accountId}] Using Baileys v${version.join('.')} (latest: ${isLatest})`);

  const sock = makeWASocket({
    version,
    auth: state,
    logger: logger as never,
    ...WHATSAPP_SOCKET_OPTIONS,
    getMessage: async (key) => {
      if (key?.id) {
        try {
          const row = getDatabase()
            .prepare('SELECT raw_json FROM messages WHERE id = ? AND account_id = ?')
            .get(key.id, accountId) as { raw_json: string | null } | undefined;
          if (row?.raw_json) {
            const parsed = JSON.parse(row.raw_json) as { message?: proto.IMessage };
            return parsed.message;
          }
        } catch {
          // Ignore lookup error
        }
      }
      return undefined;
    },
  });

  rt.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    noteConnectionEvent();
    if (rt.stopped) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      rt.currentQr = qr;
      rt.status.state = 'qr_ready';
      rt.status.connected = false;
      logger.info(
        `[whatsapp:${accountId}] QR ready for "${acct.label}". Open ${getPublicUrl()}/profiles or /qr?account=${accountId}`
      );
      if (accountId === 'default') {
        qrcode.generate(qr, { small: true });
      }
      emitAccountUpdatedEvent(getWhatsAppStatus(accountId));
    }

    if (connection === 'close') {
      rt.status.connected = false;
      rt.status.state = 'close';
      rt.currentQr = null;
      emitAccountUpdatedEvent(getWhatsAppStatus(accountId));

      if (rt.stopped) return;

      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      logger.info(
        `[whatsapp:${accountId}] Connection closed (code=${statusCode}, reconnect=${shouldReconnect})`
      );

      if (shouldReconnect) {
        rt.reconnectTimer = setTimeout(() => {
          if (!rt.stopped) {
            initWhatsAppAccount(accountId).catch((err) =>
              logger.error({ err: err }, `[whatsapp:${accountId}] Reconnect failed:`)
            );
          }
        }, 5000);
      } else {
        logger.error(
          `[whatsapp:${accountId}] Logged out from WhatsApp. Reconnect or remove account to re-pair.`
        );
      }
    } else if (connection === 'open') {
      rt.currentQr = null;
      rt.status.connected = true;
      rt.status.state = 'open';
      rt.status.lastConnectedTime = Date.now();

      const userJid = sock?.user?.id || null;
      rt.status.userJid = userJid;
      rt.status.userName = sock?.user?.name || null;
      rt.status.phoneNumber = extractPhoneNumberFromJid(userJid);

      updateAccountRecord(accountId, {
        user_jid: rt.status.userJid,
        user_name: rt.status.userName,
        phone_number: rt.status.phoneNumber,
      });

      logger.info(
        `[whatsapp:${accountId}] Connected as ${rt.status.userName || rt.status.phoneNumber || userJid} (${acct.label})`
      );
      emitAccountUpdatedEvent(getWhatsAppStatus(accountId));

      setTimeout(() => {
        if (!rt.stopped) {
          syncGroups(accountId).catch((e) =>
            logger.error({ err: e }, `[whatsapp:${accountId}] Initial group sync error:`)
          );
        }
      }, 2000);
    }
  });

  sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, syncType }) => {
    if (rt.stopped) return;
    logger.info(
      `[whatsapp:${accountId}] History sync (${syncType}): ${chats?.length || 0} chats, ${contacts?.length || 0} contacts, ${messages?.length || 0} messages`
    );

    if (chats) {
      for (const chat of chats) {
        if (!chat.id || chat.id === 'status@broadcast') continue;
        upsertChatRecord(
          chat.id,
          chat.name || null,
          extractPhoneNumberFromJid(chat.id),
          null,
          null,
          accountId
        );
      }
    }

    if (contacts) {
      for (const contact of contacts) {
        if (!contact.id) continue;
        const name = contact.name || contact.notify || null;
        if (name) {
          updateContactName(contact.id, name, accountId);
        }
      }
    }

    if (messages && messages.length > 0) {
      const messagesToSave: ChatMessage[] = [];
      for (const msg of messages) {
        if (!msg.message) continue;
        const chatJid = msg.key.remoteJid;
        if (!chatJid || chatJid === 'status@broadcast') continue;

        const senderJid = msg.key.participant || msg.key.remoteJid || '';
        const text = extractMessageText(msg.message);
        if (!text) continue;

        const rawTimestamp = Number(msg.messageTimestamp);
        const timestamp =
          !isNaN(rawTimestamp) && rawTimestamp > 0
            ? rawTimestamp > 1e11
              ? rawTimestamp
              : rawTimestamp * 1000
            : Date.now();
        const fromMe = msg.key.fromMe ? 1 : 0;
        const senderName = msg.pushName || null;
        const phoneNumber = extractRealPhoneFromMessageKey(msg.key as MessageKeyLike);

        messagesToSave.push({
          id:
            msg.key.id ||
            `hist_${accountId}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
          account_id: accountId,
          chat_jid: chatJid,
          sender_jid: senderJid,
          sender_name: senderName,
          phone_number: phoneNumber,
          text: text || '[Media Message]',
          timestamp,
          from_me: fromMe,
          is_read: 1,
          raw_json: JSON.stringify(msg),
        });
      }

      if (messagesToSave.length > 0) {
        try {
          const count = saveMessagesBatch(messagesToSave);
          logger.info(`[whatsapp:${accountId}] Saved ${count} historical messages.`);
        } catch (err) {
          logger.error({ err: err }, `[whatsapp:${accountId}] Error saving historical batch:`);
        }
      }
    }
  });

  sock.ev.on('messages.upsert', async (m) => {
    if (rt.stopped) return;
    for (const msg of m.messages) {
      if (!msg.message) continue;

      const chatJid = msg.key.remoteJid;
      if (!chatJid || chatJid === 'status@broadcast') continue;

      const senderJid = msg.key.participant || msg.key.remoteJid || '';
      const text = extractMessageText(msg.message);
      if (!text) continue;

      const rawTimestamp = Number(msg.messageTimestamp);
      const timestamp =
        !isNaN(rawTimestamp) && rawTimestamp > 0
          ? rawTimestamp > 1e11
            ? rawTimestamp
            : rawTimestamp * 1000
          : Date.now();
      const fromMe = msg.key.fromMe ? 1 : 0;
      const senderName = msg.pushName || null;
      const phoneNumber = extractRealPhoneFromMessageKey(msg.key as MessageKeyLike);

      const chatMessage: ChatMessage = {
        id:
          msg.key.id ||
          `msg_${accountId}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        account_id: accountId,
        chat_jid: chatJid,
        sender_jid: senderJid,
        sender_name: senderName,
        phone_number: phoneNumber,
        text: text || '[Media Message]',
        timestamp,
        from_me: fromMe,
        is_read: fromMe ? 1 : 0,
        raw_json: JSON.stringify(msg),
      };

      try {
        saveMessage(chatMessage);
        emitLiveMessageEvent(chatMessage);
        notifyNewMessageForProfiling(chatMessage);
        logger.info(
          `[whatsapp:${accountId}] ${fromMe ? 'OUT' : 'IN'} ${chatJid}: ${text.slice(0, 60)}`
        );
      } catch (err) {
        logger.error({ err: err }, `[whatsapp:${accountId}] Failed to save message:`);
      }
    }
  });

  sock.ev.on('messages.update', (updates) => {
    if (rt.stopped) return;
    for (const update of updates) {
      const id = update.key?.id;
      const state = deliveryStateFromBaileysStatus(update.update?.status);
      if (id && state !== 'unknown') recordMessageDeliveryState(accountId, id, state);
    }
  });

  sock.ev.on('message-receipt.update', (receipts) => {
    if (rt.stopped) return;
    for (const entry of receipts) {
      const id = entry.key?.id;
      if (!id) continue;
      const receipt = entry.receipt as { readTimestamp?: unknown; receiptTimestamp?: unknown };
      if (receipt?.readTimestamp) recordMessageDeliveryState(accountId, id, 'read');
      else if (receipt?.receiptTimestamp) recordMessageDeliveryState(accountId, id, 'delivered');
    }
  });

  sock.ev.on('contacts.upsert', (contacts) => {
    if (rt.stopped) return;
    for (const contact of contacts) {
      if (contact.id && (contact.name || contact.notify)) {
        updateContactName(contact.id, contact.name || contact.notify || '', accountId);
      }
    }
  });

  rt.groupSyncInterval = setInterval(() => {
    if (!rt.stopped && rt.status.connected) {
      syncGroups(accountId).catch(() => {});
    }
  }, 15 * 60 * 1000);

  return sock;
}

export async function initAllWhatsAppAccounts(): Promise<void> {
  const accounts = listWhatsAppAccounts();
  logger.info(`[whatsapp] Initializing ${accounts.length} configured account(s)...`);
  for (const acct of accounts) {
    try {
      await initWhatsAppAccount(acct.id);
    } catch (err) {
      logger.error({ err: err }, `[whatsapp] Failed to initialize account "${acct.id}":`);
    }
  }
}

export async function createWhatsAppAccount(label: string): Promise<{
  account: WhatsAppAccount;
  status: WhatsAppStatus;
}> {
  const account = createAccountRecord(label);
  await initWhatsAppAccount(account.id);
  const status = getWhatsAppStatus(account.id);
  emitAccountUpdatedEvent(status);
  return { account, status };
}

export async function reconnectWhatsAppAccount(accountId: string): Promise<WhatsAppStatus> {
  const acct = getWhatsAppAccount(accountId);
  if (!acct) {
    throw new Error(`Account "${accountId}" not found.`);
  }
  await initWhatsAppAccount(accountId);
  const status = getWhatsAppStatus(accountId);
  emitAccountUpdatedEvent(status);
  return status;
}

export async function removeWhatsAppAccount(
  accountId: string
): Promise<{ deleted: boolean; accountId: string }> {
  if (accountId === 'default') {
    throw new Error('Cannot delete the primary default WhatsApp account.');
  }
  stopAccountRuntime(accountId, true);
  runtimes.delete(accountId);
  const deleted = deleteAccountRecord(accountId);
  emitAccountUpdatedEvent({
    accountId,
    label: accountId,
    isPrimary: false,
    connected: false,
    state: 'close',
    userJid: null,
    userName: null,
    phoneNumber: null,
    qrCode: null,
    lastConnectedTime: null,
  });
  return { deleted, accountId };
}

export async function sendWhatsAppMessage(
  recipientIdentifier: string,
  text: string,
  accountIdentifier?: string,
  replyToMessageId?: string,
  runtimeOverride?: AccountRuntime
): Promise<{
  success: boolean;
  accountId: string;
  messageId: string;
  recipient: string;
  timestamp: number;
  replyToMessageId?: string;
}> {
  const accountId = runtimeOverride?.accountId || resolveAccountIdFromDb(accountIdentifier);
  const rt = runtimeOverride ?? runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    throw new Error(
      `WhatsApp account "${accountId}" is not connected. Please scan QR code or wait for connection.`
    );
  }

  const { jid, cleanNumber } = normalizePhoneNumber(recipientIdentifier, accountId);
  if (isOutboundOptedOut(accountId, jid)) {
    throw new Error(`Recipient ${jid} is opted out of outbound messages.`);
  }
  const quoted = replyToMessageId
    ? resolveQuotedMessage(accountId, jid, replyToMessageId)
    : undefined;

  logger.info(`[whatsapp:${accountId}] Sending message to ${jid}: "${text.slice(0, 60)}"`);
  const result = await rt.sock
    .sendMessage(jid, { text }, quoted ? { quoted: quoted as never } : undefined)
    .catch((err: unknown) => {
      logger.error({ err: err, accountId: accountId, jid: jid }, `[whatsapp:${accountId}] Failed to send message to ${jid}:`);
      throw err;
    });

  const messageId = result?.key.id || `sent_${accountId}_${Date.now()}`;
  const now = Date.now();

  const outgoingMessage: ChatMessage = {
    id: messageId,
    account_id: accountId,
    chat_jid: jid,
    sender_jid: rt.sock.user?.id || 'me',
    sender_name: rt.sock.user?.name || 'Me',
    phone_number: cleanNumber,
    text,
    timestamp: now,
    from_me: 1,
    is_read: 1,
    raw_json: JSON.stringify(result),
  };

  saveMessage(outgoingMessage);
  emitLiveMessageEvent(outgoingMessage);
  notifyNewMessageForProfiling(outgoingMessage);
  recordMessageDeliveryState(accountId, messageId, 'sent');

  return {
    success: true,
    accountId,
    messageId,
    recipient: jid,
    timestamp: now,
    ...(replyToMessageId ? { replyToMessageId } : {}),
  };
}

export interface SendWhatsAppMediaInput {
  recipientIdentifier: string;
  mediaType: OutboundMediaType;
  source: string;
  caption?: string;
  fileName?: string;
  mimetype?: string;
  ptt?: boolean;
  replyToMessageId?: string;
  accountIdentifier?: string;
}

export interface SendWhatsAppMediaResult {
  success: boolean;
  accountId: string;
  messageId: string;
  recipient: string;
  mediaType: OutboundMediaType;
  mimetype: string;
  fileSize: number;
  fileName: string;
  timestamp: number;
  replyToMessageId?: string;
}

export async function sendWhatsAppMedia(
  input: SendWhatsAppMediaInput,
  runtimeOverride?: AccountRuntime
): Promise<SendWhatsAppMediaResult> {
  if (!['image', 'video', 'audio', 'document'].includes(input.mediaType)) {
    throw new Error('media_type must be one of: image, video, audio, document.');
  }

  const accountId = runtimeOverride?.accountId || resolveAccountIdFromDb(input.accountIdentifier);
  const rt = runtimeOverride ?? runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    throw new Error(
      `WhatsApp account "${accountId}" is not connected. Please scan QR code or wait for connection.`
    );
  }

  const { jid, cleanNumber } = normalizePhoneNumber(input.recipientIdentifier, accountId);
  if (isOutboundOptedOut(accountId, jid)) {
    throw new Error(`Recipient ${jid} is opted out of outbound messages.`);
  }
  const quoted = input.replyToMessageId
    ? resolveQuotedMessage(accountId, jid, input.replyToMessageId)
    : undefined;
  const media = await loadOutboundMedia(input.source, {
    mediaType: input.mediaType,
    fileName: input.fileName,
    mimetype: input.mimetype,
  });

  const content = buildOutboundMediaContent({
    mediaType: input.mediaType,
    buffer: media.buffer,
    mimetype: media.mimetype,
    caption: input.caption,
    fileName: media.fileName,
    ptt: input.ptt,
  });

  logger.info(
    `[whatsapp:${accountId}] Sending ${input.mediaType} (${media.size} bytes) to ${jid}`
  );
  const result = await rt.sock
    .sendMessage(jid, content, quoted ? { quoted: quoted as never } : undefined)
    .catch((err: unknown) => {
      logger.error({ err: err, accountId: accountId, jid: jid }, `[whatsapp:${accountId}] Failed to send media to ${jid}:`);
      throw err;
    });

  const messageId = result?.key.id || `sent_${accountId}_${Date.now()}`;
  const timestamp = Date.now();
  const text = extractMessageText(result?.message) || input.caption || `[${input.mediaType}]`;

  const outgoingMessage: ChatMessage = {
    id: messageId,
    account_id: accountId,
    chat_jid: jid,
    sender_jid: rt.sock.user?.id || 'me',
    sender_name: rt.sock.user?.name || 'Me',
    phone_number: cleanNumber,
    text,
    timestamp,
    from_me: 1,
    is_read: 1,
    raw_json: result ? JSON.stringify(result) : null,
  };

  saveMessage(outgoingMessage);
  emitLiveMessageEvent(outgoingMessage);
  notifyNewMessageForProfiling(outgoingMessage);
  recordMessageDeliveryState(accountId, messageId, 'sent');

  return {
    success: true,
    accountId,
    messageId,
    recipient: jid,
    mediaType: input.mediaType,
    mimetype: media.mimetype,
    fileSize: media.size,
    fileName: media.fileName,
    timestamp,
    ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
  };
}

export async function sendWhatsAppReaction(
  messageId: string,
  emoji: string,
  accountIdentifier?: string
): Promise<{
  success: boolean;
  accountId: string;
  messageId: string;
  chatJid: string;
  emoji: string;
  removed: boolean;
  reactionMessageId: string;
  timestamp: number;
}> {
  const normalizedEmoji = normalizeReactionEmoji(emoji);
  const requestedAccount =
    accountIdentifier && accountIdentifier.trim().toLowerCase() !== 'all'
      ? resolveAccountIdFromDb(accountIdentifier)
      : undefined;
  const row = getMessageById(messageId, requestedAccount);

  if (!row) {
    if (requestedAccount) {
      const elsewhere = getMessageById(messageId);
      if (elsewhere) {
        throw new Error(
          `Message "${messageId}" belongs to WhatsApp account "${elsewhere.account_id || 'default'}", not "${requestedAccount}".`
        );
      }
    }
    throw new Error(`Message "${messageId}" was not found in the local message database.`);
  }

  const accountId = row.account_id || 'default';
  const rt = runtimes.get(accountId);
  if (!rt?.sock || !rt.status.connected) {
    throw new Error(
      `WhatsApp account "${accountId}" is not connected. Please scan QR code or wait for connection.`
    );
  }

  let content: proto.IMessage | null | undefined;
  if (row.raw_json) {
    try {
      const raw = JSON.parse(row.raw_json) as { message?: proto.IMessage };
      content = normalizeMessageContent(raw.message) || raw.message;
    } catch {
      content = null;
    }
  }
  if (content?.reactionMessage) {
    throw new Error(
      'Cannot add a reaction to a reaction message. Pick the message the reaction is attached to.'
    );
  }

  const key = buildReactionKey(row);
  const result = await rt.sock.sendMessage(row.chat_jid, { react: { text: normalizedEmoji, key } });

  const timestamp = Date.now();
  const reactionMessageId = result?.key?.id || `reaction_${accountId}_${timestamp}`;
  const reactionText = normalizedEmoji
    ? `[Reaction: ${normalizedEmoji} on msg ${messageId}]`
    : `[Removed reaction on msg ${messageId}]`;
  const rawPayload =
    result ||
    ({
      key: { remoteJid: row.chat_jid, fromMe: true, id: reactionMessageId },
      message: { reactionMessage: { text: normalizedEmoji, key } },
    } as proto.IWebMessageInfo);

  const outgoingMessage: ChatMessage = {
    id: reactionMessageId,
    account_id: accountId,
    chat_jid: row.chat_jid,
    sender_jid: rt.sock.user?.id || 'me',
    sender_name: rt.sock.user?.name || 'Me',
    phone_number: null,
    text: reactionText,
    timestamp,
    from_me: 1,
    is_read: 1,
    raw_json: JSON.stringify(rawPayload),
  };

  try {
    saveMessage(outgoingMessage);
    emitLiveMessageEvent(outgoingMessage);
    notifyNewMessageForProfiling(outgoingMessage);
  } catch (err) {
    logger.error({ err: err }, `[whatsapp:${accountId}] Failed to save reaction message:`);
  }

  return {
    success: true,
    accountId,
    messageId,
    chatJid: row.chat_jid,
    emoji: normalizedEmoji,
    removed: normalizedEmoji === '',
    reactionMessageId,
    timestamp,
  };
}
