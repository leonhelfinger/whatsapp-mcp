import { recordHealthSnapshot } from './analytics.js';
import { createAutomationRule } from './automations.js';
import { getDatabase, saveMessage } from './db/index.js';
import { logger } from './logger.js';
import { createOutboundDraft } from './outbound-drafts.js';
import { enqueueOutbox } from './outbound-outbox.js';
import { rebuildContactProfile } from './profiles/index.js';
import { createReminder } from './reminders.js';
import { indexSemanticMemory, semanticMemoryStats } from './semantic-memory.js';
import { completeTask, createTask } from './tasks.js';
import { updateChatWorkflow } from './workflow.js';

export interface DemoSeedOptions {
  /** Wipe existing demo tables before seeding. Never point this at production data. */
  force?: boolean;
  now?: number;
}

export interface DemoSeedResult {
  seeded: boolean;
  reason?: string;
  messages: number;
  profiles: number;
  memories: number;
  tasks: number;
  reminders: number;
  drafts: number;
  outbox: number;
  automation_rules: number;
  embeddings: { indexed_messages: number; indexed_memories: number; model: string } | null;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const MAYA = '15551234567@s.whatsapp.net';
const TOBIAS = '15557654321@s.whatsapp.net';
const NINA = '15559876543@s.whatsapp.net';
const HANNAH = '15552223333@s.whatsapp.net';
const STUDIO = '120363000000000001@g.us';

function clearDemoTables(): void {
  const db = getDatabase();
  db.transaction(() => {
    for (const table of [
      'semantic_embeddings',
      'automation_runs',
      'automation_rules',
      'webhook_deliveries',
      'webhook_endpoints',
      'health_snapshots',
      'outbound_outbox',
      'outbound_drafts',
      'draft_edits',
      'outbound_audit',
      'reminders',
      'chat_tasks',
      'chat_workflow',
      'conversation_memories',
      'contact_profiles',
      'messages',
      'chats',
    ]) {
      db.exec(`DELETE FROM ${table}`);
    }
  })();
}

/**
 * Populate an empty demo workspace (or reset it with force). Idempotent when
 * messages already exist and force is false. Uses local hash embeddings.
 */
export async function seedDemoDataAsync(
  options: DemoSeedOptions = {}
): Promise<DemoSeedResult> {
  const now = options.now ?? Date.now();
  const db = getDatabase();

  const existingMessages = (db.prepare('SELECT COUNT(*) AS count FROM messages').get() as {
    count: number;
  }).count;
  if (existingMessages > 0 && !options.force) {
    return {
      seeded: false,
      reason: 'Workspace already has messages; demo seed skipped (use DEMO_SEED_FORCE=true or --force to reset).',
      messages: existingMessages,
      profiles: 0,
      memories: 0,
      tasks: 0,
      reminders: 0,
      drafts: 0,
      outbox: 0,
      automation_rules: 0,
      embeddings: null,
    };
  }
  if (options.force) clearDemoTables();

  let messageCount = 0;
  const addMessage = (
    id: string,
    chatJid: string,
    fromMe: boolean,
    timestamp: number,
    text: string,
    opts: { senderName?: string; senderJid?: string; isRead?: boolean } = {}
  ) => {
    saveMessage({
      id,
      account_id: 'default',
      chat_jid: chatJid,
      sender_jid: fromMe ? 'me@s.whatsapp.net' : opts.senderJid ?? chatJid,
      sender_name: fromMe ? 'Me' : opts.senderName ?? chatJid.split('@')[0],
      phone_number: fromMe || chatJid.endsWith('@g.us') ? null : chatJid.split('@')[0],
      text,
      timestamp,
      from_me: fromMe ? 1 : 0,
      is_read: fromMe || opts.isRead !== false ? 1 : 0,
      raw_json: null,
    });
    messageCount += 1;
  };

  // --- Maya: close friend, awaiting a reply about the lease -----------------
  addMessage('demo-maya-1', MAYA, false, now - 6 * DAY - 2 * HOUR, 'Hey! Are we still on for dinner on Thursday?', { senderName: 'Maya Berger' });
  addMessage('demo-maya-2', MAYA, true, now - 6 * DAY - 90 * 60_000, 'Yes! Thursday at 7 works for me. Same place?');
  addMessage('demo-maya-3', MAYA, false, now - 6 * DAY - 60 * 60_000, 'Perfect. I will book the table.', { senderName: 'Maya Berger' });
  addMessage('demo-maya-4', MAYA, true, now - 5 * DAY - 3 * HOUR, 'Let me know if you need me to bring anything.');
  addMessage('demo-maya-5', MAYA, false, now - 2 * HOUR, 'Quick question — did you get the signed lease back?', { senderName: 'Maya Berger', isRead: false });

  // --- Tobias: consulting client, invoice conversation ----------------------
  addMessage('demo-tobias-1', TOBIAS, false, now - 9 * DAY, 'Hi Leon, could you send the invoice for the consulting work in March?', { senderName: 'Tobias Kern' });
  addMessage('demo-tobias-2', TOBIAS, true, now - 9 * DAY + HOUR, 'Of course — I will send it over today.');
  addMessage('demo-tobias-3', TOBIAS, false, now - 8 * DAY, 'Thanks! Please include the travel costs as a separate line.', { senderName: 'Tobias Kern' });
  addMessage('demo-tobias-4', TOBIAS, true, now - 8 * DAY + 2 * HOUR, 'Will do. I will attach the receipts as well.');
  addMessage('demo-tobias-5', TOBIAS, true, now - 4 * DAY, 'Invoice #2031 is attached, with travel costs listed separately.');
  addMessage('demo-tobias-6', TOBIAS, false, now - 3 * DAY - 4 * HOUR, 'Received, thank you. Our finance team will process it this week.', { senderName: 'Tobias Kern' });
  addMessage('demo-tobias-7', TOBIAS, true, now - 3 * DAY - 3 * HOUR, 'Perfect, let me know if anything is missing.');

  // --- Nina: friend, hiking plans, awaiting a reply -------------------------
  addMessage('demo-nina-1', NINA, false, now - 5 * DAY, 'Do you want to join the hike on Saturday?', { senderName: 'Nina Vogel' });
  addMessage('demo-nina-2', NINA, true, now - 5 * DAY + HOUR, 'Sounds great! What time are we starting?');
  addMessage('demo-nina-3', NINA, false, now - 5 * DAY + 2 * HOUR, 'Around 9, meeting at the lake.', { senderName: 'Nina Vogel' });
  addMessage('demo-nina-4', NINA, true, now - 4 * DAY, 'Works for me. I will bring coffee.');
  addMessage('demo-nina-5', NINA, false, now - DAY, 'Great! Should I bring snacks for everyone?', { senderName: 'Nina Vogel', isRead: false });

  // --- Studio Nordlicht: group chat ------------------------------------------
  addMessage('demo-studio-1', STUDIO, false, now - 7 * DAY, 'Morning all — the new studio schedule starts on Monday.', { senderName: 'Jonas', senderJid: '15550001111@s.whatsapp.net' });
  addMessage('demo-studio-2', STUDIO, false, now - 7 * DAY + 30 * 60_000, 'Thanks Jonas! I have updated the calendar.', { senderName: 'Sophie', senderJid: '15550002222@s.whatsapp.net' });
  addMessage('demo-studio-3', STUDIO, true, now - 6 * DAY, 'Noted, I will move my shoots to Tuesday and Thursday.');
  addMessage('demo-studio-4', STUDIO, false, now - 2 * DAY, 'Can everyone confirm their October slots by Friday?', { senderName: 'Jonas', senderJid: '15550001111@s.whatsapp.net', isRead: false });

  // --- Hannah: family ---------------------------------------------------------
  addMessage('demo-hannah-1', HANNAH, false, now - 12 * DAY, "Don't forget Sunday lunch at ours!", { senderName: 'Hannah Vogel' });
  addMessage('demo-hannah-2', HANNAH, true, now - 12 * DAY + HOUR, "Wouldn't miss it. See you Sunday.");
  addMessage('demo-hannah-3', HANNAH, true, now - DAY, 'I will bring the cake.');

  // --- Profiles: baseline metrics + enriched fields ---------------------------
  const profiles: Array<{
    jid: string;
    labels: string[];
    tags: string[];
    relationship: string;
    bio: string;
    style: string;
    languages: string;
    topics: string[];
    guidelines: string;
    pinned: string;
    samples: string[];
    groupContext: string | null;
    details: Array<{ type: string; label: string; value: string; note?: string }>;
  }> = [
    {
      jid: MAYA,
      labels: ['Friend'],
      tags: ['Dinner', 'Lease'],
      relationship: 'Close friend since university; lives in Zurich.',
      bio: 'Maya works in urban planning and recently moved into a new apartment.',
      style: 'Warm, casual and brief; mixes English with a little German. Sends follow-up questions in one message.',
      languages: 'English, German',
      topics: ['Thursday dinner', 'signed lease', 'hiking'],
      guidelines: 'Keep replies casual and short; use her first name; no formal sign-offs. Answer her question directly first.',
      pinned: 'Prefers evening calls after 19:00. Table usually booked at Trattoria da Lucia.',
      samples: ['Yes! Thursday works for me.', 'Let me check and get back to you.'],
      groupContext: null,
      details: [
        { type: 'address', label: 'Favorite restaurant', value: 'Trattoria da Lucia, Zurich', note: 'Table usually booked under Maya' },
      ],
    },
    {
      jid: TOBIAS,
      labels: ['Client', 'Work'],
      tags: ['Invoice', 'Consulting'],
      relationship: 'Consulting client at Kern Logistics.',
      bio: 'Tobias runs operations at a mid-sized logistics company and forwards invoices to finance.',
      style: 'Direct, polite business English; short emails; references invoice numbers and dates.',
      languages: 'English, German',
      topics: ['invoice #2031', 'travel costs', 'finance team'],
      guidelines: 'Use a professional tone and reference invoice numbers. List travel costs separately and attach receipts.',
      pinned: 'Invoices go to the finance team; travel costs must be a separate line item.',
      samples: ['Thanks — I will send that over today.'],
      groupContext: null,
      details: [
        { type: 'email', label: 'Finance contact', value: 'finance@kern-logistics.example', note: 'Invoices go to the finance team' },
      ],
    },
    {
      jid: NINA,
      labels: ['Friend', 'Travel'],
      tags: ['Hiking'],
      relationship: 'Outdoorsy friend from the climbing gym.',
      bio: 'Nina organises weekend hikes around the lake and is training for a trek in the Alps.',
      style: 'Energetic, casual; uses short questions and emojis sparingly.',
      languages: 'English, German',
      topics: ['Saturday hike', 'snacks', 'lake meeting point'],
      guidelines: 'Reply casually and confirm logistics (time, place, what to bring).',
      pinned: 'Hike starts at 9:00 at the lake car park.',
      samples: ['Sounds great! What time are we starting?', 'Works for me. I will bring coffee.'],
      groupContext: null,
      details: [],
    },
    {
      jid: STUDIO,
      labels: ['Group', 'Community'],
      tags: ['Studio'],
      relationship: 'Independent designers sharing the Studio Nordlicht space.',
      bio: 'Group for studio scheduling, bookings and shared equipment.',
      style: 'Friendly, fast group chat; emojis are fine; keep replies concise.',
      languages: 'English, German',
      topics: ['October slots', 'new studio schedule', 'equipment'],
      guidelines: 'Keep replies short and useful for the whole group; confirm deadlines explicitly.',
      pinned: 'October slot confirmations are due by Friday.',
      samples: ['Noted, I will move my shoots to Tuesday and Thursday.'],
      groupContext: 'Studio Nordlicht — shared studio schedule and bookings. Key members: Jonas, Sophie.',
      details: [],
    },
    {
      jid: HANNAH,
      labels: ['Family'],
      tags: ['Sunday lunch'],
      relationship: 'Family — aunt; hosts Sunday lunches.',
      bio: 'Hannah lives nearby and hosts the family Sunday lunch almost every week.',
      style: 'Warm, short messages; English with occasional German phrases.',
      languages: 'English, German',
      topics: ['Sunday lunch', 'bringing the cake'],
      guidelines: 'Warm and familiar; confirm attendance and what to bring.',
      pinned: 'Sunday lunch starts at 12:30.',
      samples: ["Wouldn't miss it. See you Sunday."],
      groupContext: null,
      details: [],
    },
  ];

  const updateProfile = db.prepare(
    `UPDATE contact_profiles
     SET core_labels = ?, custom_tags = ?, relationship = ?, bio_and_facts = ?,
         communication_style = ?, preferred_languages = ?, ongoing_topics = ?,
         writing_guidelines = ?, pinned_notes = ?, sample_replies = ?,
         group_context = ?, shared_details = ?, needs_ai_refresh = 0,
         pending_new_messages = 0, last_ai_updated_at = ?, updated_at = ?
     WHERE jid = ?`
  );
  let profileCount = 0;
  for (const profile of profiles) {
    try {
      rebuildContactProfile(profile.jid, { accountId: 'default' });
      updateProfile.run(
        JSON.stringify(profile.labels),
        JSON.stringify(profile.tags),
        profile.relationship,
        profile.bio,
        profile.style,
        profile.languages,
        JSON.stringify(profile.topics),
        profile.guidelines,
        profile.pinned,
        JSON.stringify(profile.samples),
        profile.groupContext,
        JSON.stringify(profile.details),
        now,
        now,
        profile.jid
      );
      profileCount += 1;
    } catch (err) {
      logger.warn({ err, jid: profile.jid }, '[demo] Could not seed profile');
    }
  }

  // --- Conversation memories -------------------------------------------------
  const insertMemory = db.prepare(
    `INSERT INTO conversation_memories (account_id, chat_jid, note, tags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const memories: Array<[string, string, string[], number]> = [
    [MAYA, 'Maya asked whether the signed lease came back; she is waiting for a reply.', ['lease', 'follow-up'], now - DAY],
    [TOBIAS, 'Invoice #2031 includes travel costs as a separate line; finance processes it this week.', ['invoice', 'billing'], now - 2 * DAY],
    [NINA, 'Saturday hike starts at 9:00 at the lake; Nina offered to bring snacks.', ['hiking', 'plans'], now - 2 * DAY],
    [STUDIO, 'October studio slots must be confirmed by Friday.', ['studio', 'deadline'], now - 2 * DAY],
  ];
  for (const [jid, note, tags, ts] of memories) {
    insertMemory.run('default', jid, note, JSON.stringify(tags), ts, ts);
  }

  // --- Workflow state --------------------------------------------------------
  updateChatWorkflow('default', MAYA, { pinned: true, task: 'Reply about the signed lease' });
  updateChatWorkflow('default', TOBIAS, { status: 'done' });
  updateChatWorkflow('default', STUDIO, { task: 'Confirm October studio slots by Friday' });

  // --- Thread tasks ----------------------------------------------------------
  const overdueTask = createTask({
    accountId: 'default',
    chatJid: MAYA,
    chatName: 'Maya Berger',
    title: 'Reply about the signed lease',
    notes: 'Maya asked two hours ago whether the lease came back.',
    dueAt: now - 2 * HOUR,
    assignedTo: 'Leon',
    createdBy: 'demo',
    now: now - 2 * HOUR,
  });
  createTask({
    accountId: 'default',
    chatJid: TOBIAS,
    chatName: 'Tobias Kern',
    title: 'Follow up on invoice #2031',
    notes: 'Finance team processes it this week; check back if nothing arrives.',
    dueAt: now + 2 * DAY,
    assignedTo: 'Leon',
    createdBy: 'demo',
    now,
  });
  createTask({
    accountId: 'default',
    chatJid: NINA,
    chatName: 'Nina Vogel',
    title: 'Confirm Saturday hike logistics',
    notes: 'Reply about snacks and the 9:00 lake meeting point.',
    dueAt: now + 3 * DAY,
    assignedTo: 'Leon',
    createdBy: 'demo',
    now,
  });
  const doneTask = createTask({
    accountId: 'default',
    chatJid: HANNAH,
    chatName: 'Hannah Vogel',
    title: 'Bring cake for Sunday lunch',
    createdBy: 'demo',
    now: now - 2 * DAY,
  });
  completeTask(doneTask.id, now - DAY);

  // --- Reminders -------------------------------------------------------------
  try {
    createReminder({
      accountId: 'default',
      chatJid: TOBIAS,
      chatName: 'Tobias Kern',
      message: 'Check whether finance has paid invoice #2031',
      dueAt: now + 2 * DAY,
      condition: 'time',
      createdBy: 'demo',
      now,
    });
  } catch (err) {
    logger.warn({ err }, '[demo] Could not seed pending reminder');
  }
  db.prepare(
    `INSERT INTO reminders
      (id, account_id, chat_jid, chat_name, message, due_at, condition, baseline_ts,
       status, created_by, created_at, updated_at, triggered_at, completed_at)
     VALUES (?, 'default', ?, ?, ?, ?, 'time', ?, 'due', 'demo', ?, ?, ?, NULL)`
  ).run(
    'rem_demo_due_reminder',
    MAYA,
    'Maya Berger',
    'Reply to Maya about the signed lease',
    now - HOUR,
    now - 3 * HOUR,
    now - 3 * HOUR,
    now - HOUR,
    now - HOUR
  );

  // --- Drafts awaiting approval ---------------------------------------------
  try {
    createOutboundDraft({
      accountId: 'default',
      recipient: MAYA,
      recipientJid: MAYA,
      kind: 'text',
      body: 'Hi Maya — yes, the signed lease came back this morning. I will send you a copy tonight.',
      createdBy: 'assistant',
      now,
    });
    createOutboundDraft({
      accountId: 'default',
      recipient: NINA,
      recipientJid: NINA,
      kind: 'text',
      body: 'Yes, please bring snacks for everyone — I will handle coffee. See you at 9 at the lake!',
      createdBy: 'assistant',
      now,
    });
  } catch (err) {
    logger.warn({ err }, '[demo] Could not seed drafts');
  }

  // --- Scheduled outbox item -------------------------------------------------
  try {
    enqueueOutbox({
      accountId: 'default',
      kind: 'text',
      recipient: NINA,
      recipientJid: NINA,
      body: 'Looking forward to Saturday — see you at the lake at 9!',
      reason: 'scheduled',
      scheduledFor: now + 6 * HOUR,
      createdBy: 'demo',
      now,
    });
  } catch (err) {
    logger.warn({ err }, '[demo] Could not seed outbox item');
  }

  // --- Example automation rule (not executed in demo mode) -------------------
  try {
    createAutomationRule({
      name: 'Invoice triage',
      description: 'Tag client chats and create a follow-up task when an invoice is mentioned.',
      accountId: 'default',
      triggerType: 'message_received',
      conditions: { text_contains: ['invoice'], is_group: false },
      actions: [
        { type: 'add_profile_tag', tag: 'Invoice' },
        { type: 'set_workflow_task', text: 'Handle invoice from {sender_name}: {text}' },
        { type: 'create_reminder', message: 'Follow up on invoice with {sender_name}', in_hours: 24 },
      ],
      createdBy: 'demo',
      now,
    });
  } catch (err) {
    logger.warn({ err }, '[demo] Could not seed automation rule');
  }

  // --- Semantic index (offline hash embeddings by default) -------------------
  let embeddings: DemoSeedResult['embeddings'] = null;
  try {
    await indexSemanticMemory({ limit: 500, now });
    const stats = semanticMemoryStats();
    embeddings = {
      indexed_messages: stats.indexed_messages,
      indexed_memories: stats.indexed_memories,
      model: stats.model_id,
    };
  } catch (err) {
    logger.warn(
      { err },
      '[demo] Semantic indexing failed (set EMBEDDINGS_PROVIDER=hash for offline demo search)'
    );
  }

  try {
    recordHealthSnapshot(now);
  } catch (err) {
    logger.debug({ err }, '[demo] Could not record initial health snapshot');
  }

  return {
    seeded: true,
    messages: messageCount,
    profiles: profileCount,
    memories: memories.length,
    tasks: 4,
    reminders: 2,
    drafts: 2,
    outbox: 1,
    automation_rules: 1,
    embeddings,
  };
}
