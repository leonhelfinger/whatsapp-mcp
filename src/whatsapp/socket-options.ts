import { Browsers } from '@whiskeysockets/baileys';

/**
 * Options shared by every WhatsApp account socket.
 *
 * Keep `markOnlineOnConnect` false. Baileys defaults it to true, which sends
 * an `available` presence as soon as the socket opens. WhatsApp then treats
 * the linked device as active and silences push notifications on the phone.
 * Sending `unavailable` instead keeps the phone's notifications working while
 * the bridge continues receiving messages normally.
 */
export const WHATSAPP_SOCKET_OPTIONS = {
  printQRInTerminal: false,
  generateHighQualityLinkPreview: true,
  browser: Browsers.ubuntu('Chrome'),
  syncFullHistory: true,
  shouldSyncHistoryMessage: () => true,
  markOnlineOnConnect: false,
} as const;
