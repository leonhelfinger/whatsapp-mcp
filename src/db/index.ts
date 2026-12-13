export { getDatabase, closeDatabase } from './connection.js';
export {
  listWhatsAppAccounts,
  getWhatsAppAccount,
  getPrimaryAccountId,
  resolveAccountIdFromDb,
  createAccountRecord,
  updateAccountRecord,
  deleteAccountRecord,
} from './accounts.js';
export {
  saveMessage,
  saveMessagesBatch,
  upsertChatRecord,
  findChat,
  normalizePhoneNumber,
  getUnreadMessages,
  getChatHistory,
  listRecentChats,
  searchChats,
  getRecentMessagesFeed,
  getAllChatHistories,
  searchMessages,
  updateContactName,
  updateMessageText,
} from './messages.js';
export {
  collectKnownOwnerNames,
  cleanupAndRecoverRealPhoneNumbers,
  cleanupCorruptedChatNames,
} from './cleanup.js';
