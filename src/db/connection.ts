import Database from 'better-sqlite3';
import { ensureDirectories, resolvePaths } from '../config.js';

import { logger } from '../logger.js';
let dbInstance: Database.Database | null = null;
let activeDbPath: string | null = null;

export function getDatabase(): Database.Database {
  const paths = resolvePaths();
  if (dbInstance && activeDbPath !== paths.dbPath) {
    closeDatabase();
  }
  if (!dbInstance) {
    ensureDirectories(paths.storageDir);
    dbInstance = new Database(paths.dbPath);
    dbInstance.pragma('journal_mode = WAL');
    dbInstance.pragma('synchronous = NORMAL');
    activeDbPath = paths.dbPath;
    initSchema(dbInstance, paths.authDir);
  }
  return dbInstance;
}

export function closeDatabase(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // Ignore close errors during shutdown
    }
    dbInstance = null;
    activeDbPath = null;
  }
}

function initSchema(db: Database.Database, defaultAuthDir: string): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      chat_jid TEXT NOT NULL,
      sender_jid TEXT NOT NULL,
      sender_name TEXT,
      phone_number TEXT,
      text TEXT,
      timestamp INTEGER NOT NULL,
      from_me INTEGER NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      raw_json TEXT,
      PRIMARY KEY (account_id, id)
    );

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbound_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      status TEXT NOT NULL,
      recipient_jid TEXT,
      message_id TEXT,
      detail TEXT,
      auth_label TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_outbound_audit_created_at ON outbound_audit(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_outbound_audit_message ON outbound_audit(message_id);

    CREATE TABLE IF NOT EXISTS outbound_optouts (
      account_id TEXT NOT NULL,
      jid TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, jid)
    );

    CREATE TABLE IF NOT EXISTS message_delivery (
      account_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, message_id)
    );

    CREATE TABLE IF NOT EXISTS conversation_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      note TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversation_memories_chat
      ON conversation_memories(account_id, chat_jid, updated_at DESC);

    CREATE TABLE IF NOT EXISTS chat_workflow (
      account_id TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      snoozed_until INTEGER,
      task TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, chat_jid)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_workflow_status
      ON chat_workflow(status, snoozed_until);

    CREATE TABLE IF NOT EXISTS outbound_drafts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      recipient_jid TEXT,
      kind TEXT NOT NULL DEFAULT 'text',
      body TEXT,
      media_type TEXT,
      source TEXT,
      file_name TEXT,
      mimetype TEXT,
      ptt INTEGER NOT NULL DEFAULT 0,
      reply_to_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      original_body TEXT NOT NULL DEFAULT '',
      final_body TEXT NOT NULL DEFAULT '',
      edited INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER,
      approved_by TEXT,
      approved_at INTEGER,
      sent_at INTEGER,
      sent_message_id TEXT,
      sent_account_id TEXT,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_outbound_drafts_status
      ON outbound_drafts(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_outbound_drafts_account
      ON outbound_drafts(account_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS draft_edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      chat_jid TEXT,
      draft_id TEXT,
      original_text TEXT NOT NULL,
      final_text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_draft_edits_chat
      ON draft_edits(account_id, chat_jid, created_at DESC);

    CREATE TABLE IF NOT EXISTS outbound_outbox (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'text',
      recipient TEXT NOT NULL,
      recipient_jid TEXT,
      body TEXT,
      media_type TEXT,
      source TEXT,
      file_name TEXT,
      mimetype TEXT,
      ptt INTEGER NOT NULL DEFAULT 0,
      reply_to_message_id TEXT,
      draft_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      reason TEXT,
      scheduled_for INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 8,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      sent_at INTEGER,
      sent_message_id TEXT,
      sent_account_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_outbound_outbox_due
      ON outbound_outbox(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_outbound_outbox_created
      ON outbound_outbox(created_at DESC);

    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      chat_jid TEXT,
      chat_name TEXT,
      message TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      condition TEXT NOT NULL DEFAULT 'time',
      baseline_ts INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      triggered_at INTEGER,
      completed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_reminders_due
      ON reminders(status, due_at);
    CREATE INDEX IF NOT EXISTS idx_reminders_account
      ON reminders(account_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      description TEXT,
      secret TEXT NOT NULL,
      bearer_token TEXT,
      account_ids TEXT,
      events TEXT NOT NULL DEFAULT '["*"]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_success_at INTEGER,
      last_failure_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      endpoint_id TEXT NOT NULL,
      event_id TEXT,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_attempt_at INTEGER NOT NULL,
      response_status INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivered_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
      ON webhook_deliveries(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint
      ON webhook_deliveries(endpoint_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS chat_tasks (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      chat_name TEXT,
      title TEXT NOT NULL,
      notes TEXT,
      due_at INTEGER,
      assigned_to TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_chat_tasks_chat
      ON chat_tasks(account_id, chat_jid, status, due_at);
    CREATE INDEX IF NOT EXISTS idx_chat_tasks_status
      ON chat_tasks(status, due_at);

    CREATE TABLE IF NOT EXISTS health_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      accounts_connected INTEGER NOT NULL DEFAULT 0,
      accounts_total INTEGER NOT NULL DEFAULT 0,
      outbox_pending INTEGER NOT NULL DEFAULT 0,
      outbox_failed INTEGER NOT NULL DEFAULT 0,
      reminders_due INTEGER NOT NULL DEFAULT 0,
      drafts_pending INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_health_snapshots_created
      ON health_snapshots(created_at DESC);

    CREATE TABLE IF NOT EXISTS automation_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      account_id TEXT,
      trigger_type TEXT NOT NULL DEFAULT 'message_received',
      conditions TEXT NOT NULL DEFAULT '{}',
      actions TEXT NOT NULL DEFAULT '[]',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_triggered_at INTEGER,
      trigger_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS automation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      account_id TEXT,
      chat_jid TEXT,
      matched_at INTEGER NOT NULL,
      actions_applied TEXT NOT NULL DEFAULT '[]',
      UNIQUE(rule_id, event_key)
    );

    CREATE INDEX IF NOT EXISTS idx_automation_runs_rule
      ON automation_runs(rule_id, matched_at DESC);

    CREATE TABLE IF NOT EXISTS semantic_embeddings (
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      chat_jid TEXT,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      text_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (kind, ref_id, model)
    );

    CREATE INDEX IF NOT EXISTS idx_semantic_embeddings_account
      ON semantic_embeddings(account_id, kind, model);

    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      phone_number TEXT,
      last_message_text TEXT,
      last_active_time INTEGER,
      unread_count INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_messages_chat_jid ON messages(chat_jid);
    CREATE INDEX IF NOT EXISTS idx_messages_sender_jid ON messages(sender_jid);
    CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_is_read ON messages(is_read);
    CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone_number);
    CREATE INDEX IF NOT EXISTS idx_chats_name ON chats(name);

    CREATE TABLE IF NOT EXISTS contact_profiles (
      jid TEXT PRIMARY KEY,
      display_name TEXT,
      phone_number TEXT,
      is_group INTEGER NOT NULL DEFAULT 0,
      core_labels TEXT NOT NULL DEFAULT '[]',
      custom_tags TEXT NOT NULL DEFAULT '[]',
      pinned_labels TEXT NOT NULL DEFAULT '[]',
      relationship TEXT,
      bio_and_facts TEXT,
      communication_style TEXT,
      preferred_languages TEXT,
      ongoing_topics TEXT NOT NULL DEFAULT '[]',
      writing_guidelines TEXT,
      pinned_notes TEXT,
      sample_replies TEXT NOT NULL DEFAULT '[]',
      group_context TEXT,
      style_metrics TEXT,
      shared_details TEXT NOT NULL DEFAULT '[]',
      is_hidden INTEGER NOT NULL DEFAULT 0,
      merged_jids TEXT NOT NULL DEFAULT '[]',
      last_analyzed_msg_ts INTEGER NOT NULL DEFAULT 0,
      pending_new_messages INTEGER NOT NULL DEFAULT 0,
      needs_ai_refresh INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_ai_updated_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_profiles_display_name ON contact_profiles(display_name);
    CREATE INDEX IF NOT EXISTS idx_profiles_is_group ON contact_profiles(is_group);
    CREATE INDEX IF NOT EXISTS idx_profiles_needs_refresh ON contact_profiles(needs_ai_refresh);
    CREATE INDEX IF NOT EXISTS idx_profiles_updated_at ON contact_profiles(updated_at);
  `);

  const profileCols = (
    db.prepare('PRAGMA table_info(contact_profiles)').all() as Array<{ name: string }>
  ).map((c) => c.name);

  if (!profileCols.includes('is_hidden')) {
    db.exec('ALTER TABLE contact_profiles ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0');
  }
  if (!profileCols.includes('merged_jids')) {
    db.exec("ALTER TABLE contact_profiles ADD COLUMN merged_jids TEXT NOT NULL DEFAULT '[]'");
  }
  if (!profileCols.includes('shared_details')) {
    db.exec("ALTER TABLE contact_profiles ADD COLUMN shared_details TEXT NOT NULL DEFAULT '[]'");
  }

  const auditCols = (
    db.prepare('PRAGMA table_info(outbound_audit)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!auditCols.includes('auth_label')) {
    db.exec('ALTER TABLE outbound_audit ADD COLUMN auth_label TEXT');
  }

  const webhookCols = (
    db.prepare('PRAGMA table_info(webhook_endpoints)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!webhookCols.includes('bearer_token')) {
    db.exec('ALTER TABLE webhook_endpoints ADD COLUMN bearer_token TEXT');
  }
  if (!webhookCols.includes('account_ids')) {
    db.exec('ALTER TABLE webhook_endpoints ADD COLUMN account_ids TEXT');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_accounts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      auth_dir TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      phone_number TEXT,
      user_name TEXT,
      user_jid TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  db.prepare(`
    INSERT OR IGNORE INTO whatsapp_accounts (id, label, auth_dir, is_primary, created_at)
    VALUES ('default', 'Primary', ?, 1, ?)
  `).run(defaultAuthDir, Date.now());

  const messageCols = (
    db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!messageCols.includes('account_id')) {
    db.exec("ALTER TABLE messages ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'");
  }

  const messagePkCols = db
    .prepare('PRAGMA table_info(messages)')
    .all() as Array<{ name: string; pk: number }>;
  const hasCompositeMessagePk = messagePkCols.some(
    (c) => c.name === 'account_id' && c.pk > 0
  );

  if (!hasCompositeMessagePk) {
    db.transaction(() => {
      db.exec(`
        DROP TRIGGER IF EXISTS messages_ai;
        DROP TRIGGER IF EXISTS messages_ad;
        DROP TRIGGER IF EXISTS messages_au;
        DROP TABLE IF EXISTS messages_fts;

        CREATE TABLE messages_v2 (
          id TEXT NOT NULL,
          account_id TEXT NOT NULL DEFAULT 'default',
          chat_jid TEXT NOT NULL,
          sender_jid TEXT NOT NULL,
          sender_name TEXT,
          phone_number TEXT,
          text TEXT,
          timestamp INTEGER NOT NULL,
          from_me INTEGER NOT NULL,
          is_read INTEGER NOT NULL DEFAULT 0,
          raw_json TEXT,
          PRIMARY KEY (account_id, id)
        );

        INSERT OR IGNORE INTO messages_v2 (
          id, account_id, chat_jid, sender_jid, sender_name, phone_number,
          text, timestamp, from_me, is_read, raw_json
        )
        SELECT
          id, account_id, chat_jid, sender_jid, sender_name, phone_number,
          text, timestamp, from_me, is_read, raw_json
        FROM messages;

        DROP TABLE messages;
        ALTER TABLE messages_v2 RENAME TO messages;
      `);
    })();
    logger.info('[db] Migrated messages table to composite PRIMARY KEY (account_id, id).');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_chat_jid ON messages(chat_jid);
    CREATE INDEX IF NOT EXISTS idx_messages_sender_jid ON messages(sender_jid);
    CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_is_read ON messages(is_read);
    CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone_number);
    CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);
    CREATE INDEX IF NOT EXISTS idx_messages_account_id ON messages(account_id);
    CREATE INDEX IF NOT EXISTS idx_messages_acct_chat_ts ON messages(account_id, chat_jid, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_acct_sender_ts ON messages(account_id, sender_jid, timestamp DESC);
  `);

  setupMessageSearch(db, !hasCompositeMessagePk);

  const chatsCols = db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string; pk: number }>;
  const chatsHasAccountPk = chatsCols.some((c) => c.name === 'account_id' && c.pk > 0);
  if (!chatsHasAccountPk) {
    const hasAccountCol = chatsCols.some((c) => c.name === 'account_id');
    db.transaction(() => {
      db.exec(`
        CREATE TABLE chats_v2 (
          account_id TEXT NOT NULL DEFAULT 'default',
          jid TEXT NOT NULL,
          name TEXT,
          phone_number TEXT,
          last_message_text TEXT,
          last_active_time INTEGER,
          unread_count INTEGER DEFAULT 0,
          PRIMARY KEY (account_id, jid)
        );
        INSERT OR IGNORE INTO chats_v2 (account_id, jid, name, phone_number, last_message_text, last_active_time, unread_count)
        SELECT ${hasAccountCol ? 'account_id' : "'default'"}, jid, name, phone_number, last_message_text, last_active_time, unread_count FROM chats;
        DROP TABLE chats;
        ALTER TABLE chats_v2 RENAME TO chats;
        CREATE INDEX IF NOT EXISTS idx_chats_name ON chats(name);
        CREATE INDEX IF NOT EXISTS idx_chats_account_id ON chats(account_id);
      `);
    })();
    logger.info('[db] Migrated chats table to composite PRIMARY KEY (account_id, jid).');
  }

  const profCols = db.prepare('PRAGMA table_info(contact_profiles)').all() as Array<{ name: string; pk: number }>;
  const profHasAccountPk = profCols.some((c) => c.name === 'account_id' && c.pk > 0);
  if (!profHasAccountPk) {
    const hasAccountCol = profCols.some((c) => c.name === 'account_id');
    db.transaction(() => {
      db.exec(`
        CREATE TABLE contact_profiles_v2 (
          account_id TEXT NOT NULL DEFAULT 'default',
          jid TEXT NOT NULL,
          display_name TEXT,
          phone_number TEXT,
          is_group INTEGER NOT NULL DEFAULT 0,
          core_labels TEXT NOT NULL DEFAULT '[]',
          custom_tags TEXT NOT NULL DEFAULT '[]',
          pinned_labels TEXT NOT NULL DEFAULT '[]',
          relationship TEXT,
          bio_and_facts TEXT,
          communication_style TEXT,
          preferred_languages TEXT,
          ongoing_topics TEXT NOT NULL DEFAULT '[]',
          writing_guidelines TEXT,
          pinned_notes TEXT,
          sample_replies TEXT NOT NULL DEFAULT '[]',
          group_context TEXT,
          style_metrics TEXT,
          shared_details TEXT NOT NULL DEFAULT '[]',
          is_hidden INTEGER NOT NULL DEFAULT 0,
          merged_jids TEXT NOT NULL DEFAULT '[]',
          last_analyzed_msg_ts INTEGER NOT NULL DEFAULT 0,
          pending_new_messages INTEGER NOT NULL DEFAULT 0,
          needs_ai_refresh INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_ai_updated_at INTEGER,
          PRIMARY KEY (account_id, jid)
        );
        INSERT OR IGNORE INTO contact_profiles_v2 (
          account_id, jid, display_name, phone_number, is_group,
          core_labels, custom_tags, pinned_labels,
          relationship, bio_and_facts, communication_style, preferred_languages,
          ongoing_topics, writing_guidelines, pinned_notes,
          sample_replies, group_context, style_metrics, shared_details,
          is_hidden, merged_jids, last_analyzed_msg_ts, pending_new_messages,
          needs_ai_refresh, created_at, updated_at, last_ai_updated_at
        )
        SELECT
          ${hasAccountCol ? 'account_id' : "'default'"}, jid, display_name, phone_number, is_group,
          core_labels, custom_tags, pinned_labels,
          relationship, bio_and_facts, communication_style, preferred_languages,
          ongoing_topics, writing_guidelines, pinned_notes,
          sample_replies, group_context, style_metrics, shared_details,
          is_hidden, merged_jids, last_analyzed_msg_ts, pending_new_messages,
          needs_ai_refresh, created_at, updated_at, last_ai_updated_at
        FROM contact_profiles;
        DROP TABLE contact_profiles;
        ALTER TABLE contact_profiles_v2 RENAME TO contact_profiles;
        CREATE INDEX IF NOT EXISTS idx_profiles_display_name ON contact_profiles(display_name);
        CREATE INDEX IF NOT EXISTS idx_profiles_is_group ON contact_profiles(is_group);
        CREATE INDEX IF NOT EXISTS idx_profiles_needs_refresh ON contact_profiles(needs_ai_refresh);
        CREATE INDEX IF NOT EXISTS idx_profiles_updated_at ON contact_profiles(updated_at);
        CREATE INDEX IF NOT EXISTS idx_profiles_account_id ON contact_profiles(account_id);
      `);
    })();
    logger.info('[db] Migrated contact_profiles table to composite PRIMARY KEY (account_id, jid).');
  }
}

function setupMessageSearch(db: Database.Database, forceRebuild: boolean): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
      USING fts5(text, sender_name, content='messages', content_rowid='rowid');

    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text, sender_name)
      VALUES (new.rowid, COALESCE(new.text, ''), COALESCE(new.sender_name, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text, sender_name)
      VALUES ('delete', old.rowid, COALESCE(old.text, ''), COALESCE(old.sender_name, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text, sender_name)
      VALUES ('delete', old.rowid, COALESCE(old.text, ''), COALESCE(old.sender_name, ''));
      INSERT INTO messages_fts(rowid, text, sender_name)
      VALUES (new.rowid, COALESCE(new.text, ''), COALESCE(new.sender_name, ''));
    END;
  `);

  const initialized = db
    .prepare("SELECT value FROM app_meta WHERE key = 'messages_fts_initialized'")
    .get() as { value: string } | undefined;

  if (forceRebuild || !initialized) {
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
    db.prepare(`
      INSERT INTO app_meta (key, value) VALUES ('messages_fts_initialized', '1')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run();
  }
}
