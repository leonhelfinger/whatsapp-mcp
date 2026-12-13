export {
  extractMessageText,
  extractPhoneNumberFromJid,
  extractRealPhoneFromMessageKey,
  type MessageKeyLike,
} from './parser.js';
export {
  getWhatsAppStatus,
  listWhatsAppAccountStatuses,
  getCurrentQr,
  syncGroups,
  requestChatHistory,
  syncAllChatsHistory,
  downloadAndSaveMedia,
  getContactAvatarPath,
  reparseStoredMessages,
  initWhatsAppAccount,
  initAllWhatsAppAccounts,
  shutdownAllWhatsAppAccounts,
  createWhatsAppAccount,
  reconnectWhatsAppAccount,
  removeWhatsAppAccount,
  sendWhatsAppMessage,
} from './manager.js';
