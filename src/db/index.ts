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
  buildFts5Query,
  parseSearchTimestamp,
  getMessageById,
  updateContactName,
  updateMessageText,
  type MessageSearchFilters,
} from './messages.js';
export {
  collectKnownOwnerNames,
  cleanupAndRecoverRealPhoneNumbers,
  cleanupCorruptedChatNames,
} from './cleanup.js';
