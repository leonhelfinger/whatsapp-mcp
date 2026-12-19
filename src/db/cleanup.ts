import { getOwnerNames, getOwnerPhones } from '../config.js';
import { listWhatsAppAccounts } from './accounts.js';
import { getDatabase } from './connection.js';

import { logger } from '../logger.js';
function collectKnownOwnerPhones(explicitPhones?: string[]): Set<string> {
  const set = new Set<string>(getOwnerPhones());
  if (explicitPhones) {
    for (const p of explicitPhones) {
      const clean = p.replace(/\D/g, '');
      if (clean) set.add(clean);
    }
  }
  for (const acct of listWhatsAppAccounts()) {
    if (acct.phone_number) {
      const clean = acct.phone_number.replace(/\D/g, '');
      if (clean) set.add(clean);
    }
  }
  return set;
}

export function collectKnownOwnerNames(explicitNames?: string[]): Set<string> {
  const set = new Set<string>(getOwnerNames().map((n) => n.trim().toLowerCase()).filter(Boolean));
  if (explicitNames) {
    for (const n of explicitNames) {
      const clean = n.trim().toLowerCase();
      if (clean) set.add(clean);
    }
  }
  for (const acct of listWhatsAppAccounts()) {
    if (acct.user_name) {
      const clean = acct.user_name.trim().toLowerCase();
      if (clean) set.add(clean);
    }
  }
  return set;
}

export function cleanupAndRecoverRealPhoneNumbers(ownerPhones?: string[]): {
  chats_updated: number;
  profiles_updated: number;
  real_phones_recovered: number;
} {
  const db = getDatabase();
  const knownOwners = collectKnownOwnerPhones(ownerPhones);

  const extractPn = (jid?: string | null): string | null => {
    if (!jid || !jid.endsWith('@s.whatsapp.net')) return null;
    const clean = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
    return clean && !knownOwners.has(clean) ? clean : null;
  };

  const pnCache = new Map<string, string | null>();
  const recoverRealPnFromMessages = (accountId: string, jid: string): string | null => {
    const cacheKey = `${accountId}:${jid}`;
    if (pnCache.has(cacheKey)) {
      return pnCache.get(cacheKey) ?? null;
    }

    const rows = db
      .prepare(
        'SELECT raw_json FROM messages WHERE account_id = ? AND chat_jid = ? AND raw_json IS NOT NULL ORDER BY timestamp DESC LIMIT 20'
      )
      .all(accountId, jid) as Array<{ raw_json: string }>;

    for (const r of rows) {
      if (!r.raw_json.includes('@s.whatsapp.net')) continue;
      try {
        const parsed = JSON.parse(r.raw_json) as {
          key?: {
            senderPn?: string;
            remoteJidAlt?: string;
            participantPn?: string;
            participantAlt?: string;
          };
        };
        const k = parsed?.key || {};
        for (const cand of [k.senderPn, k.remoteJidAlt, k.participantPn, k.participantAlt]) {
          const pn = extractPn(cand);
          if (pn) {
            pnCache.set(cacheKey, pn);
            return pn;
          }
        }
      } catch {
        // Ignore invalid raw JSON rows
      }
    }
    pnCache.set(cacheKey, null);
    return null;
  };

  let chatsUpdated = 0;
  let realPhonesRecovered = 0;
  const allChats = db
    .prepare('SELECT account_id, jid, phone_number FROM chats')
    .all() as Array<{ account_id: string; jid: string; phone_number: string | null }>;
  const updChatPn = db.prepare('UPDATE chats SET phone_number = ? WHERE account_id = ? AND jid = ?');

  for (const c of allChats) {
    let correctPn: string | null = null;
    if (c.jid.endsWith('@s.whatsapp.net')) {
      correctPn = c.jid.split('@')[0].split(':')[0].replace(/\D/g, '') || null;
    } else if (c.jid.endsWith('@lid')) {
      correctPn = recoverRealPnFromMessages(c.account_id, c.jid);
      if (correctPn) realPhonesRecovered++;
    }
    if (correctPn !== c.phone_number) {
      updChatPn.run(correctPn, c.account_id, c.jid);
      chatsUpdated++;
    }
  }

  let profilesUpdated = 0;
  const allProfiles = db
    .prepare('SELECT account_id, jid, phone_number, merged_jids FROM contact_profiles')
    .all() as Array<{
    account_id: string;
    jid: string;
    phone_number: string | null;
    merged_jids: string;
  }>;
  const updProfilePn = db.prepare(
    'UPDATE contact_profiles SET phone_number = ? WHERE account_id = ? AND jid = ?'
  );

  for (const p of allProfiles) {
    let correctPn: string | null = null;
    if (p.jid.endsWith('@s.whatsapp.net')) {
      correctPn = p.jid.split('@')[0].split(':')[0].replace(/\D/g, '') || null;
    } else if (p.jid.endsWith('@lid')) {
      correctPn = recoverRealPnFromMessages(p.account_id, p.jid);
      if (!correctPn) {
        try {
          const merged = JSON.parse(p.merged_jids || '[]') as string[];
          for (const mj of merged) {
            if (mj.endsWith('@s.whatsapp.net')) {
              correctPn = mj.split('@')[0].split(':')[0].replace(/\D/g, '') || null;
              break;
            }
          }
        } catch {
          // Ignore invalid merged_jids JSON
        }
      }
    }
    if (correctPn !== p.phone_number) {
      updProfilePn.run(correctPn, p.account_id, p.jid);
      profilesUpdated++;
    }
  }

  if (chatsUpdated > 0 || profilesUpdated > 0) {
    logger.info(
      `[db] Phone cleanup: ${chatsUpdated} chats updated, ${profilesUpdated} profiles updated (${realPhonesRecovered} recovered from @lid metadata).`
    );
  }

  return {
    chats_updated: chatsUpdated,
    profiles_updated: profilesUpdated,
    real_phones_recovered: realPhonesRecovered,
  };
}

export function cleanupCorruptedChatNames(ownerNames?: string[]): {
  chats_fixed: number;
  profiles_fixed: number;
} {
  const db = getDatabase();
  const loweredOwners = collectKnownOwnerNames(ownerNames);
  const isOwnerName = (name?: string | null): boolean =>
    Boolean(name && loweredOwners.has(name.trim().toLowerCase()));

  const recoverRealName = (accountId: string, jid: string): string | null => {
    const byChatRows = db
      .prepare(
        "SELECT sender_name FROM messages WHERE account_id = ? AND chat_jid = ? AND from_me = 0 AND sender_name IS NOT NULL AND sender_name != '' ORDER BY timestamp DESC LIMIT 100"
      )
      .all(accountId, jid) as Array<{ sender_name: string }>;
    for (const r of byChatRows) {
      const candidate = r.sender_name.replace(/^~/, '').trim();
      if (candidate && !isOwnerName(candidate)) return candidate;
    }

    const bySenderRows = db
      .prepare(
        "SELECT sender_name FROM messages WHERE account_id = ? AND sender_jid = ? AND from_me = 0 AND sender_name IS NOT NULL AND sender_name != '' ORDER BY timestamp DESC LIMIT 50"
      )
      .all(accountId, jid) as Array<{ sender_name: string }>;
    for (const r of bySenderRows) {
      const candidate = r.sender_name.replace(/^~/, '').trim();
      if (candidate && !isOwnerName(candidate)) return candidate;
    }
    return null;
  };

  let chatsFixed = 0;
  const dmChats = db
    .prepare("SELECT account_id, jid, name FROM chats WHERE jid NOT LIKE '%@g.us'")
    .all() as Array<{ account_id: string; jid: string; name: string | null }>;

  const updateChatName = db.prepare('UPDATE chats SET name = ? WHERE account_id = ? AND jid = ?');
  for (const c of dmChats) {
    if (!c.name || isOwnerName(c.name)) {
      const recovered = recoverRealName(c.account_id, c.jid);
      if (recovered !== c.name) {
        updateChatName.run(recovered, c.account_id, c.jid);
        chatsFixed++;
      }
    }
  }

  let profilesFixed = 0;
  const dmProfiles = db
    .prepare('SELECT account_id, jid, display_name FROM contact_profiles WHERE is_group = 0')
    .all() as Array<{ account_id: string; jid: string; display_name: string | null }>;

  const updateProfileName = db.prepare(
    'UPDATE contact_profiles SET display_name = ? WHERE account_id = ? AND jid = ?'
  );
  for (const p of dmProfiles) {
    if (!p.display_name || isOwnerName(p.display_name)) {
      const recovered = recoverRealName(p.account_id, p.jid);
      if (recovered !== p.display_name) {
        updateProfileName.run(recovered, p.account_id, p.jid);
        profilesFixed++;
      }
    }
  }

  if (chatsFixed > 0 || profilesFixed > 0) {
    logger.info(
      `[db] Cleaned corrupted owner names: ${chatsFixed} chats fixed, ${profilesFixed} profiles fixed.`
    );
  }
  return { chats_fixed: chatsFixed, profiles_fixed: profilesFixed };
}
