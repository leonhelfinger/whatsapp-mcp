import crypto from 'node:crypto';
import { getDatabase } from './db/index.js';
import { emitAppEvent, onAppEvent, type AppEvent } from './events.js';
import { logger } from './logger.js';
import { createReminder } from './reminders.js';
import { updateChatWorkflow } from './workflow.js';

export const AUTOMATION_TRIGGER_TYPES = ['message_received', 'message_sent'] as const;
export type AutomationTriggerType = (typeof AUTOMATION_TRIGGER_TYPES)[number];

function triggerForEvent(eventType: string): AutomationTriggerType | null {
  if (eventType === 'message.received') return 'message_received';
  if (eventType === 'message.sent') return 'message_sent';
  return null;
}

function eventTypeForTrigger(trigger: AutomationTriggerType): 'message.received' | 'message.sent' {
  return trigger === 'message_sent' ? 'message.sent' : 'message.received';
}

export interface AutomationConditions {
  text_contains?: string[];
  text_matches?: string;
  chat_jid?: string;
  chat_contains?: string;
  sender_jid?: string;
  sender_contains?: string;
  is_group?: boolean;
  has_media?: boolean;
}

export type AutomationAction =
  | { type: 'set_workflow_task'; text: string; status: 'open' | 'done' }
  | { type: 'pin_chat' }
  | { type: 'mute_chat' }
  | { type: 'snooze_chat'; minutes: number }
  | { type: 'add_profile_tag'; tag: string }
  | { type: 'create_reminder'; message: string; in_minutes: number; if_no_reply: boolean };

export interface AutomationRule {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  account_id: string | null;
  trigger_type: AutomationTriggerType;
  conditions: AutomationConditions;
  actions: AutomationAction[];
  created_by: string | null;
  created_at: number;
  updated_at: number;
  last_triggered_at: number | null;
  trigger_count: number;
}

interface AutomationRuleRow extends Omit<AutomationRule, 'enabled' | 'conditions' | 'actions' | 'trigger_type'> {
  enabled: number;
  trigger_type: string;
  conditions: string;
  actions: string;
}

export interface AutomationRun {
  id: number;
  rule_id: string;
  event_key: string;
  account_id: string | null;
  chat_jid: string | null;
  matched_at: number;
  actions_applied: unknown[];
}

const MAX_ACTIONS = 10;
const MAX_TEMPLATE_LENGTH = 1000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeAutomationConditions(raw: unknown): AutomationConditions {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new Error('conditions must be an object.');
  const output: AutomationConditions = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    switch (key) {
      case 'text_contains': {
        const list = Array.isArray(value) ? value : [value];
        const needles = list
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean);
        if (needles.length === 0 || needles.length > 20) {
          throw new Error('condition text_contains needs 1–20 non-empty strings.');
        }
        if (needles.some((item) => item.length > 200)) {
          throw new Error('condition text_contains strings must be at most 200 characters.');
        }
        output.text_contains = needles;
        break;
      }
      case 'text_matches': {
        if (typeof value !== 'string' || !value.trim() || value.length > 200) {
          throw new Error('condition text_matches must be a regex string of 1–200 characters.');
        }
        try {
          new RegExp(value, 'i');
        } catch (err) {
          throw new Error(
            `condition text_matches is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        output.text_matches = value;
        break;
      }
      case 'chat_jid':
      case 'sender_jid': {
        if (typeof value !== 'string' || !value.trim() || value.length > 256) {
          throw new Error(`condition ${key} must be a non-empty string (max 256).`);
        }
        output[key] = value.trim();
        break;
      }
      case 'chat_contains':
      case 'sender_contains': {
        if (typeof value !== 'string' || !value.trim() || value.length > 200) {
          throw new Error(`condition ${key} must be a non-empty string (max 200).`);
        }
        output[key] = value.trim();
        break;
      }
      case 'is_group':
      case 'has_media': {
        if (typeof value !== 'boolean') {
          throw new Error(`condition ${key} must be true or false.`);
        }
        output[key] = value;
        break;
      }
      default:
        throw new Error(
          `Unknown condition "${key}". Allowed: text_contains, text_matches, chat_jid, chat_contains, sender_jid, sender_contains, is_group, has_media.`
        );
    }
  }
  return output;
}

function positiveMinutes(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a positive number.`);
  return n;
}

export function normalizeAutomationActions(raw: unknown): AutomationAction[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('actions must be a non-empty array (at most 10).');
  }
  if (raw.length > MAX_ACTIONS) {
    throw new Error(`A rule may have at most ${MAX_ACTIONS} actions.`);
  }
  const output: AutomationAction[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainObject(item)) throw new Error(`actions[${index}] must be an object.`);
    const type = item.type;
    switch (type) {
      case 'set_workflow_task': {
        if (typeof item.text !== 'string' || !item.text.trim()) {
          throw new Error(`actions[${index}].text is required for set_workflow_task.`);
        }
        if (item.text.length > MAX_TEMPLATE_LENGTH) {
          throw new Error(`actions[${index}].text is too long (max ${MAX_TEMPLATE_LENGTH}).`);
        }
        const status = item.status === undefined ? 'open' : item.status;
        if (status !== 'open' && status !== 'done') {
          throw new Error(`actions[${index}].status must be "open" or "done".`);
        }
        output.push({ type: 'set_workflow_task', text: item.text, status });
        break;
      }
      case 'pin_chat':
      case 'mute_chat':
        output.push({ type });
        break;
      case 'snooze_chat': {
        let minutes = 0;
        if (item.minutes !== undefined) minutes += positiveMinutes(item.minutes, `actions[${index}].minutes`);
        if (item.hours !== undefined) minutes += positiveMinutes(item.hours, `actions[${index}].hours`) * 60;
        if (minutes <= 0) minutes = 24 * 60;
        if (minutes > 30 * 24 * 60) {
          throw new Error(`actions[${index}] snooze cannot exceed 30 days.`);
        }
        output.push({ type: 'snooze_chat', minutes: Math.round(minutes) });
        break;
      }
      case 'add_profile_tag': {
        if (typeof item.tag !== 'string' || !item.tag.trim() || item.tag.trim().length > 60) {
          throw new Error(`actions[${index}].tag must be a non-empty string (max 60).`);
        }
        output.push({ type: 'add_profile_tag', tag: item.tag.trim() });
        break;
      }
      case 'create_reminder': {
        if (typeof item.message !== 'string' || !item.message.trim()) {
          throw new Error(`actions[${index}].message is required for create_reminder.`);
        }
        if (item.message.length > 500) {
          throw new Error(`actions[${index}].message is too long (max 500).`);
        }
        let minutes = 0;
        if (item.in_minutes !== undefined) {
          minutes += positiveMinutes(item.in_minutes, `actions[${index}].in_minutes`);
        }
        if (item.in_hours !== undefined) {
          minutes += positiveMinutes(item.in_hours, `actions[${index}].in_hours`) * 60;
        }
        if (minutes <= 0) minutes = 24 * 60;
        if (minutes > 366 * 24 * 60) {
          throw new Error(`actions[${index}] reminder cannot be more than 366 days ahead.`);
        }
        if (item.if_no_reply !== undefined && typeof item.if_no_reply !== 'boolean') {
          throw new Error(`actions[${index}].if_no_reply must be true or false.`);
        }
        output.push({
          type: 'create_reminder',
          message: item.message,
          in_minutes: Math.round(minutes),
          if_no_reply: item.if_no_reply === undefined ? true : item.if_no_reply,
        });
        break;
      }
      default:
        throw new Error(
          `Unknown action type "${String(type)}". Allowed: set_workflow_task, pin_chat, mute_chat, snooze_chat, add_profile_tag, create_reminder.`
        );
    }
  }
  return output;
}

function toRule(row: AutomationRuleRow): AutomationRule {
  let conditions: AutomationConditions = {};
  let actions: AutomationAction[] = [];
  try {
    conditions = JSON.parse(row.conditions) as AutomationConditions;
  } catch {
    conditions = {};
  }
  try {
    const parsed = JSON.parse(row.actions);
    if (Array.isArray(parsed)) actions = parsed as AutomationAction[];
  } catch {
    actions = [];
  }
  return {
    ...row,
    enabled: Boolean(row.enabled),
    trigger_type: AUTOMATION_TRIGGER_TYPES.includes(row.trigger_type as AutomationTriggerType)
      ? (row.trigger_type as AutomationTriggerType)
      : 'message_received',
    conditions,
    actions,
  };
}

export interface CreateAutomationRuleInput {
  name: string;
  description?: string | null;
  accountId?: string | null;
  triggerType?: string;
  conditions?: unknown;
  actions: unknown;
  enabled?: boolean;
  createdBy?: string | null;
  now?: number;
}

function validateTrigger(raw: string | undefined): AutomationTriggerType {
  const value = raw ?? 'message_received';
  if (!AUTOMATION_TRIGGER_TYPES.includes(value as AutomationTriggerType)) {
    throw new Error(`Invalid trigger_type "${value}". Allowed: ${AUTOMATION_TRIGGER_TYPES.join(', ')}.`);
  }
  return value as AutomationTriggerType;
}

export function createAutomationRule(input: CreateAutomationRuleInput): AutomationRule {
  const now = input.now ?? Date.now();
  const name = input.name.trim();
  if (!name || name.length > 120) throw new Error('Rule name must be 1–120 characters.');
  const trigger = validateTrigger(input.triggerType);
  const conditions = normalizeAutomationConditions(input.conditions);
  const actions = normalizeAutomationActions(input.actions);
  const id = `rule_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  getDatabase()
    .prepare(
      `INSERT INTO automation_rules (
        id, name, description, enabled, account_id, trigger_type, conditions, actions,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      name,
      input.description ?? null,
      input.enabled === false ? 0 : 1,
      input.accountId ?? null,
      trigger,
      JSON.stringify(conditions),
      JSON.stringify(actions),
      input.createdBy ?? null,
      now,
      now
    );
  return getAutomationRule(id)!;
}

export function getAutomationRule(id: string): AutomationRule | null {
  const row = getDatabase().prepare('SELECT * FROM automation_rules WHERE id = ?').get(id) as
    | AutomationRuleRow
    | undefined;
  return row ? toRule(row) : null;
}

export function listAutomationRules(
  options: { enabled?: boolean; limit?: number } = {}
): AutomationRule[] {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.enabled !== undefined) {
    clauses.push('enabled = ?');
    params.push(options.enabled ? 1 : 0);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = getDatabase()
    .prepare(`SELECT * FROM automation_rules ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as AutomationRuleRow[];
  return rows.map(toRule);
}

export interface UpdateAutomationRuleInput {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  accountId?: string | null;
  triggerType?: string;
  conditions?: unknown;
  actions?: unknown;
  now?: number;
}

export function updateAutomationRule(
  id: string,
  patch: UpdateAutomationRuleInput
): AutomationRule {
  const current = getAutomationRule(id);
  if (!current) throw new Error(`Automation rule "${id}" was not found.`);
  const now = patch.now ?? Date.now();
  const name = patch.name === undefined ? current.name : patch.name.trim();
  if (!name || name.length > 120) throw new Error('Rule name must be 1–120 characters.');
  const trigger = validateTrigger(patch.triggerType ?? current.trigger_type);
  const conditions =
    patch.conditions === undefined
      ? current.conditions
      : normalizeAutomationConditions(patch.conditions);
  const actions =
    patch.actions === undefined ? current.actions : normalizeAutomationActions(patch.actions);
  const description =
    patch.description === undefined ? current.description : patch.description;
  const enabled = patch.enabled === undefined ? current.enabled : patch.enabled;
  const accountId =
    patch.accountId === undefined ? current.account_id : patch.accountId;
  getDatabase()
    .prepare(
      `UPDATE automation_rules
       SET name = ?, description = ?, enabled = ?, account_id = ?, trigger_type = ?,
           conditions = ?, actions = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      name,
      description ?? null,
      enabled ? 1 : 0,
      accountId ?? null,
      trigger,
      JSON.stringify(conditions),
      JSON.stringify(actions),
      now,
      id
    );
  return getAutomationRule(id)!;
}

export function deleteAutomationRule(id: string): boolean {
  const current = getAutomationRule(id);
  if (!current) return false;
  getDatabase().prepare('DELETE FROM automation_rules WHERE id = ?').run(id);
  return true;
}

export function listAutomationRuns(
  options: { ruleId?: string; limit?: number } = {}
): AutomationRun[] {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.ruleId) {
    clauses.push('rule_id = ?');
    params.push(options.ruleId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = getDatabase()
    .prepare(`SELECT * FROM automation_runs ${where} ORDER BY matched_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as Array<Omit<AutomationRun, 'actions_applied'> & { actions_applied: string }>;
  return rows.map((row) => {
    let actions: unknown[] = [];
    try {
      const parsed = JSON.parse(row.actions_applied);
      if (Array.isArray(parsed)) actions = parsed;
    } catch {
      actions = [];
    }
    return { ...row, actions_applied: actions };
  });
}

function renderTemplate(template: string, event: AppEvent): string {
  const data = event.data;
  const values: Record<string, string> = {
    text: String(data.text ?? '').slice(0, 300),
    sender_name: String(data.sender_name ?? '').slice(0, 100),
    sender_jid: String(data.sender_jid ?? '').slice(0, 120),
    chat_jid: String(event.chat_jid ?? data.chat_jid ?? '').slice(0, 120),
    account_id: String(event.account_id ?? 'default'),
    message_id: String(data.message_id ?? ''),
  };
  return template.replace(
    /\{(text|sender_name|sender_jid|chat_jid|account_id|message_id)\}/g,
    (_match, key: string) => values[key] ?? ''
  );
}

export function evaluateAutomationConditions(
  conditions: AutomationConditions,
  event: AppEvent
): boolean {
  const text = String(event.data.text ?? '');
  const senderJid = String(event.data.sender_jid ?? '');
  const chatJid = String(event.chat_jid ?? event.data.chat_jid ?? '');
  const isGroup = Boolean(event.data.is_group) || chatJid.endsWith('@g.us');
  const hasMedia = Boolean(event.data.has_media);

  if (conditions.text_contains) {
    const haystack = text.toLowerCase();
    for (const needle of conditions.text_contains) {
      if (!haystack.includes(needle.toLowerCase())) return false;
    }
  }
  if (conditions.text_matches) {
    try {
      if (!new RegExp(conditions.text_matches, 'i').test(text)) return false;
    } catch {
      return false;
    }
  }
  if (conditions.chat_jid && chatJid !== conditions.chat_jid) return false;
  if (conditions.chat_contains && !chatJid.includes(conditions.chat_contains)) return false;
  if (conditions.sender_jid && senderJid !== conditions.sender_jid) return false;
  if (conditions.sender_contains && !senderJid.includes(conditions.sender_contains)) return false;
  if (conditions.is_group !== undefined && conditions.is_group !== isGroup) return false;
  if (conditions.has_media !== undefined && conditions.has_media !== hasMedia) return false;
  return true;
}

export interface AppliedAction {
  type: string;
  status: 'applied' | 'skipped' | 'failed';
  detail?: string;
}

function applyAutomationAction(
  action: AutomationAction,
  event: AppEvent,
  rule: AutomationRule,
  now: number
): AppliedAction {
  const accountId = event.account_id || rule.account_id || 'default';
  const chatJid =
    event.chat_jid ||
    (typeof event.data.chat_jid === 'string' ? event.data.chat_jid : null) ||
    null;
  try {
    switch (action.type) {
      case 'set_workflow_task': {
        if (!chatJid) return { type: action.type, status: 'skipped', detail: 'No chat JID' };
        const text = renderTemplate(action.text, event).trim();
        if (!text) return { type: action.type, status: 'skipped', detail: 'Rendered text is empty' };
        updateChatWorkflow(accountId, chatJid, { task: text, status: action.status });
        return { type: action.type, status: 'applied', detail: text.slice(0, 160) };
      }
      case 'pin_chat': {
        if (!chatJid) return { type: action.type, status: 'skipped', detail: 'No chat JID' };
        updateChatWorkflow(accountId, chatJid, { pinned: true });
        return { type: action.type, status: 'applied' };
      }
      case 'mute_chat': {
        if (!chatJid) return { type: action.type, status: 'skipped', detail: 'No chat JID' };
        updateChatWorkflow(accountId, chatJid, { muted: true });
        return { type: action.type, status: 'applied' };
      }
      case 'snooze_chat': {
        if (!chatJid) return { type: action.type, status: 'skipped', detail: 'No chat JID' };
        const until = now + action.minutes * 60_000;
        updateChatWorkflow(accountId, chatJid, { snoozed_until: until });
        return {
          type: action.type,
          status: 'applied',
          detail: `Snoozed until ${new Date(until).toISOString()}`,
        };
      }
      case 'add_profile_tag': {
        if (!chatJid) return { type: action.type, status: 'skipped', detail: 'No chat JID' };
        const db = getDatabase();
        const profile = db
          .prepare('SELECT custom_tags FROM contact_profiles WHERE jid = ?')
          .get(chatJid) as { custom_tags: string } | undefined;
        if (!profile) {
          return { type: action.type, status: 'skipped', detail: 'No profile for chat' };
        }
        let tags: string[] = [];
        try {
          const parsed = JSON.parse(profile.custom_tags);
          if (Array.isArray(parsed)) tags = parsed.map(String);
        } catch {
          tags = [];
        }
        if (tags.includes(action.tag)) {
          return { type: action.type, status: 'applied', detail: 'Tag already present' };
        }
        tags.push(action.tag);
        db.prepare('UPDATE contact_profiles SET custom_tags = ?, updated_at = ? WHERE jid = ?').run(
          JSON.stringify(tags),
          now,
          chatJid
        );
        return { type: action.type, status: 'applied', detail: action.tag };
      }
      case 'create_reminder': {
        if (!chatJid) return { type: action.type, status: 'skipped', detail: 'No chat JID' };
        const message = renderTemplate(action.message, event).trim();
        if (!message) {
          return { type: action.type, status: 'skipped', detail: 'Rendered message is empty' };
        }
        const reminder = createReminder({
          accountId,
          chatJid,
          chatName: chatJid,
          message,
          dueAt: now + action.in_minutes * 60_000,
          condition: action.if_no_reply ? 'no_reply' : 'time',
          createdBy: `automation:${rule.id}`,
          now,
        });
        return {
          type: action.type,
          status: 'applied',
          detail: `${reminder.id} due ${new Date(reminder.due_at).toISOString()}`,
        };
      }
      default:
        return { type: 'unknown', status: 'skipped', detail: 'Unsupported action' };
    }
  } catch (err) {
    return {
      type: action.type,
      status: 'failed',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface AutomationRuleResult {
  rule_id: string;
  rule_name: string;
  matched: boolean;
  dry_run?: boolean;
  skipped?: string;
  run_id?: number;
  actions?: AppliedAction[] | AutomationAction[] | string[];
}

/**
 * Evaluate one application event against enabled rules. Applies actions and
 * records a deduplicated run per (rule, event). Dry-run does not write.
 */
export function processAutomationEvent(
  event: AppEvent,
  options: { now?: number; dryRun?: boolean } = {}
): AutomationRuleResult[] {
  const results: AutomationRuleResult[] = [];
  const trigger = triggerForEvent(event.type);
  if (!trigger) return results;
  const now = options.now ?? Date.now();
  const rules = listAutomationRules({ enabled: true, limit: 200 });
  const db = getDatabase();

  for (const rule of rules) {
    if (rule.trigger_type !== trigger) continue;
    if (rule.account_id && event.account_id && rule.account_id !== event.account_id) continue;
    if (!evaluateAutomationConditions(rule.conditions, event)) continue;

    if (options.dryRun) {
      results.push({
        rule_id: rule.id,
        rule_name: rule.name,
        matched: true,
        dry_run: true,
        actions: rule.actions.map((action) => previewAction(action, event)),
      });
      continue;
    }

    const eventKey = `${event.type}:${String(event.data.message_id ?? event.id)}`;
    const existing = db
      .prepare('SELECT id FROM automation_runs WHERE rule_id = ? AND event_key = ?')
      .get(rule.id, eventKey) as { id: number } | undefined;
    if (existing) {
      results.push({
        rule_id: rule.id,
        rule_name: rule.name,
        matched: true,
        skipped: 'already_processed',
        run_id: existing.id,
      });
      continue;
    }

    const applied = rule.actions.map((action) =>
      applyAutomationAction(action, event, rule, now)
    );
    let runId: number;
    try {
      const insert = db
        .prepare(
          `INSERT INTO automation_runs
            (rule_id, event_key, account_id, chat_jid, matched_at, actions_applied)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          rule.id,
          eventKey,
          event.account_id ?? null,
          event.chat_jid ?? null,
          now,
          JSON.stringify(applied)
        );
      runId = Number(insert.lastInsertRowid);
    } catch (err) {
      logger.warn({ err, rule_id: rule.id, event_key: eventKey }, '[automation] Could not record run');
      results.push({
        rule_id: rule.id,
        rule_name: rule.name,
        matched: true,
        skipped: 'duplicate_or_store_error',
      });
      continue;
    }
    db.prepare(
      `UPDATE automation_rules
       SET trigger_count = trigger_count + 1, last_triggered_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(now, now, rule.id);

    emitAppEvent('automation.triggered', {
      account_id: event.account_id,
      chat_jid: event.chat_jid,
      data: {
        rule_id: rule.id,
        rule_name: rule.name,
        event_id: event.id,
        trigger: event.type,
        event_key: eventKey,
        actions: applied,
      },
    });
    results.push({
      rule_id: rule.id,
      rule_name: rule.name,
      matched: true,
      run_id: runId,
      actions: applied,
    });
  }
  return results;
}

function previewAction(action: AutomationAction, event: AppEvent): string {
  switch (action.type) {
    case 'set_workflow_task':
      return `set_workflow_task: ${renderTemplate(action.text, event).slice(0, 160)} (${action.status})`;
    case 'pin_chat':
      return 'pin_chat';
    case 'mute_chat':
      return 'mute_chat';
    case 'snooze_chat':
      return `snooze_chat: ${action.minutes} minutes`;
    case 'add_profile_tag':
      return `add_profile_tag: ${action.tag}`;
    case 'create_reminder':
      return `create_reminder: ${renderTemplate(action.message, event).slice(0, 160)} in ${action.in_minutes} min${action.if_no_reply ? ' if no reply' : ''}`;
    default:
      return 'unknown';
  }
}

export interface TestAutomationInput {
  text?: string;
  sender_name?: string;
  sender_jid?: string;
  chat_jid?: string;
  is_group?: boolean;
  has_media?: boolean;
  account_id?: string;
  now?: number;
}

/** Dry-run a rule against a sample message. Never writes or emits events. */
export function testAutomationRule(ruleId: string, input: TestAutomationInput = {}) {
  const rule = getAutomationRule(ruleId);
  if (!rule) throw new Error(`Automation rule "${ruleId}" was not found.`);
  const now = input.now ?? Date.now();
  const chatJid = input.chat_jid ?? '15550000000@s.whatsapp.net';
  const event: AppEvent = {
    id: 'evt_test',
    type: eventTypeForTrigger(rule.trigger_type),
    timestamp: now,
    account_id: input.account_id ?? rule.account_id ?? 'default',
    chat_jid: chatJid,
    data: {
      message_id: 'test',
      text: input.text ?? '',
      sender_name: input.sender_name ?? 'Test Sender',
      sender_jid: input.sender_jid ?? '15550000000@s.whatsapp.net',
      is_group: input.is_group ?? chatJid.endsWith('@g.us'),
      has_media: input.has_media ?? false,
    },
  };
  const matched = evaluateAutomationConditions(rule.conditions, event);
  return {
    rule_id: rule.id,
    rule_name: rule.name,
    trigger_type: rule.trigger_type,
    matched,
    conditions: rule.conditions,
    sample_event: event,
    would_apply: matched ? rule.actions.map((action) => previewAction(action, event)) : [],
    note: 'Dry run only: no actions were applied and no events were emitted.',
  };
}

let engineInitialized = false;
let unsubscribeEngine: (() => void) | null = null;

/** Listen for message events and run matching automation rules. Idempotent. */
export function initAutomationEngine(): void {
  if (engineInitialized) return;
  engineInitialized = true;
  unsubscribeEngine = onAppEvent((event) => {
    if (event.type !== 'message.received' && event.type !== 'message.sent') return;
    try {
      processAutomationEvent(event);
    } catch (err) {
      logger.error({ err, event_type: event.type }, '[automation] Rule processing failed');
    }
  });
}

export function resetAutomationEngineForTests(): void {
  if (unsubscribeEngine) unsubscribeEngine();
  unsubscribeEngine = null;
  engineInitialized = false;
}

export function summarizeAutomationRule(rule: AutomationRule) {
  return {
    rule_id: rule.id,
    name: rule.name,
    description: rule.description,
    enabled: rule.enabled,
    account_id: rule.account_id,
    trigger_type: rule.trigger_type,
    conditions: rule.conditions,
    actions: rule.actions,
    created_by: rule.created_by,
    created_at: new Date(rule.created_at).toISOString(),
    updated_at: new Date(rule.updated_at).toISOString(),
    last_triggered_at:
      rule.last_triggered_at === null ? null : new Date(rule.last_triggered_at).toISOString(),
    trigger_count: rule.trigger_count,
  };
}

export function summarizeAutomationRun(run: AutomationRun) {
  return {
    run_id: run.id,
    rule_id: run.rule_id,
    event_key: run.event_key,
    account_id: run.account_id,
    chat_jid: run.chat_jid,
    matched_at: new Date(run.matched_at).toISOString(),
    actions_applied: run.actions_applied,
  };
}
