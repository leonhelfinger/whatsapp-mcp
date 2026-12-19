import pino from 'pino';
import { getLogLevel } from './config.js';

/** Shared structured logger; level comes from the LOG_LEVEL environment value. */
export const logger = pino({
  level: getLogLevel(),
  name: 'whatsapp-mcp',
});
