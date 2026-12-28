import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createAutomationRule,
  deleteAutomationRule,
  getAutomationRule,
  initAutomationEngine,
  listAutomationRules,
  listAutomationRuns,
  normalizeAutomationActions,
  normalizeAutomationConditions,
  testAutomationRule,
  updateAutomationRule,
} from '../src/automations.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import { emitAppEvent, initEventBridge, onAppEvent, type AppEvent } from '../src/events.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { getProfileByJid, rebuildContactProfile } from '../src/profiles/index.js';
import { emitLiveMessageEvent } from '../src/profiles/service.js';
import { listReminders } from '../src/reminders.js';
import { getChatWorkflow, updateChatWorkflow } from '../src/workflow.js';

const JID = '15550007777@s.whatsapp.net';
const GROUP_JID = '1234567890@g.us';
const OTHER_JID = '15550008888@s.whatsapp.net';
const ENV_KEYS = ['STORAGE_DIR', 'API_KEY', 'API_KEYS', 'CRM_PASSWORD', 'RATE_LIMIT_RPM'];
const savedEnv: Record<string, string | undefined> = {};

function saveEnv(): void {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function inboundMessage(id: string, text: string, rawJson: string | null = null) {
  return {
    id,
    account_id: 'default',
    chat_jid: JID,
    sender_jid: JID,
    sender_name: 'Maya',
    phone_number: '15550007777',
    text,
    timestamp: Date.now(),
    from_me: 0,
    is_read: 0,
    raw_json: rawJson,
  };
}

describe('automation rules engine', () => {
  let tmpDir: string;

  before(() => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-automations-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();
    initEventBridge();
    initAutomationEngine();

    // Seed a baseline profile for JID so add_profile_tag has a row to update.
    saveMessage({
      id: 'automation-seed',
      account_id: 'default',
      chat_jid: JID,
      sender_jid: JID,
      sender_name: 'Maya',
      phone_number: '15550007777',
      text: 'Seed message',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 1,
      raw_json: null,
    });
    rebuildContactProfile(JID, { accountId: 'default' });
  });

  beforeEach(() => {
    getDatabase().exec(
      'DELETE FROM automation_rules; DELETE FROM automation_runs; DELETE FROM chat_workflow; DELETE FROM reminders; DELETE FROM outbound_outbox; DELETE FROM outbound_drafts;'
    );
    getDatabase()
      .prepare("UPDATE contact_profiles SET custom_tags = '[]' WHERE jid = ?")
      .run(JID);
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('validates rule names, triggers, conditions and actions', () => {
    assert.throws(
      () => createAutomationRule({ name: '  ', actions: [{ type: 'pin_chat' }] }),
      /name/i
    );
    assert.throws(
      () =>
        createAutomationRule({
          name: 'Bad trigger',
          triggerType: 'message.deleted',
          actions: [{ type: 'pin_chat' }],
        }),
      /Invalid trigger_type/
    );
    assert.throws(() => normalizeAutomationConditions({ bogus: true }), /Unknown condition/);
    assert.throws(() => normalizeAutomationConditions({ text_matches: '[' }), /regular expression/);
    assert.throws(
      () => normalizeAutomationConditions({ text_contains: [] }),
      /text_contains/
    );
    assert.throws(() => normalizeAutomationConditions({ is_group: 'yes' }), /true or false/);
    assert.throws(() => normalizeAutomationActions([]), /non-empty/);
    assert.throws(
      () => normalizeAutomationActions([{ type: 'send_message', text: 'hi' }]),
      /Unknown action/
    );
    assert.throws(
      () => normalizeAutomationActions([{ type: 'set_workflow_task' }]),
      /text is required/
    );
    assert.throws(
      () => normalizeAutomationActions([{ type: 'add_profile_tag', tag: '   ' }]),
      /tag/
    );
    assert.throws(
      () => normalizeAutomationActions([{ type: 'snooze_chat', minutes: -5 }]),
      /positive/
    );
    assert.throws(
      () => normalizeAutomationActions([{ type: 'create_reminder' }]),
      /message is required/
    );
    const snooze = normalizeAutomationActions([{ type: 'snooze_chat', hours: 2 }]);
    assert.deepEqual(snooze, [{ type: 'snooze_chat', minutes: 120 }]);
    assert.deepEqual(
      normalizeAutomationActions([{ type: 'snooze_chat' }]),
      [{ type: 'snooze_chat', minutes: 24 * 60 }]
    );
    assert.deepEqual(
      normalizeAutomationActions([
        { type: 'create_reminder', message: 'Follow up', in_hours: 2 },
      ]),
      [{ type: 'create_reminder', message: 'Follow up', in_minutes: 120, if_no_reply: true }]
    );
  });

  it('creates, lists, updates and deletes rules', () => {
    const rule = createAutomationRule({
      name: 'Rule CRUD',
      description: 'test rule',
      triggerType: 'message_received',
      conditions: { text_contains: ['hello'] },
      actions: [{ type: 'pin_chat' }],
      createdBy: 'admin-key',
      now: 1_800_004_000_000,
    });
    assert.match(rule.id, /^rule_[a-f0-9]+$/);
    assert.equal(rule.enabled, true);
    assert.equal(rule.account_id, null);
    assert.equal(rule.trigger_count, 0);
    assert.equal(rule.created_by, 'admin-key');

    const listed = listAutomationRules();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, rule.id);

    const updated = updateAutomationRule(rule.id, {
      name: 'Rule CRUD v2',
      enabled: false,
      accountId: 'default',
      conditions: { text_matches: '^hello' },
      actions: [{ type: 'mute_chat' }, { type: 'add_profile_tag', tag: 'Noisy' }],
      now: 1_800_004_001_000,
    });
    assert.equal(updated.name, 'Rule CRUD v2');
    assert.equal(updated.enabled, false);
    assert.equal(updated.account_id, 'default');
    assert.deepEqual(updated.conditions, { text_matches: '^hello' });
    assert.deepEqual(updated.actions, [
      { type: 'mute_chat' },
      { type: 'add_profile_tag', tag: 'Noisy' },
    ]);
    assert.equal(listAutomationRules({ enabled: false }).length, 1);
    assert.equal(listAutomationRules({ enabled: true }).length, 0);

    assert.throws(
      () => updateAutomationRule('rule_missing', { name: 'x' }),
      /not found/
    );
    assert.equal(deleteAutomationRule(rule.id), true);
    assert.equal(getAutomationRule(rule.id), null);
    assert.equal(deleteAutomationRule(rule.id), false);
  });

  it('runs actions on matching inbound messages, dedupes and emits automation.triggered', () => {
    const rule = createAutomationRule({
      name: 'Invoice triage',
      accountId: 'default',
      triggerType: 'message_received',
      conditions: { text_contains: ['invoice'], is_group: false },
      actions: [
        { type: 'set_workflow_task', text: 'Handle invoice from {sender_name}: {text}' },
        { type: 'pin_chat' },
        { type: 'snooze_chat', hours: 2 },
        { type: 'add_profile_tag', tag: 'Invoice' },
        {
          type: 'create_reminder',
          message: 'Follow up on invoice with {sender_name}',
          in_hours: 24,
        },
      ],
      createdBy: 'admin-key',
    });

    const emitted: AppEvent[] = [];
    const off = onAppEvent((event) => {
      if (event.type === 'automation.triggered') emitted.push(event);
    });
    const before = Date.now();
    try {
      emitLiveMessageEvent(inboundMessage('auto-msg-1', 'Please find the INVOICE attached'));
      const after = Date.now();

      const workflow = getChatWorkflow('default', JID);
      assert.equal(workflow.task, 'Handle invoice from Maya: Please find the INVOICE attached');
      assert.equal(workflow.pinned, true);
      assert.ok(workflow.snoozed_until !== null);
      assert.ok(workflow.snoozed_until! >= before + 119 * 60_000);
      assert.ok(workflow.snoozed_until! <= after + 121 * 60_000);

      const profile = getProfileByJid(JID, 'default');
      assert.ok(profile?.custom_tags.includes('Invoice'));

      const reminders = listReminders({ accountId: 'default' });
      const reminder = reminders.find((item) => item.message === 'Follow up on invoice with Maya');
      assert.ok(reminder);
      assert.equal(reminder?.condition, 'no_reply');
      assert.equal(reminder?.created_by, `automation:${rule.id}`);

      const runs = listAutomationRuns({ ruleId: rule.id });
      assert.equal(runs.length, 1);
      assert.equal(runs[0].event_key, 'message.received:auto-msg-1');
      assert.equal(runs[0].actions_applied.length, 5);
      for (const action of runs[0].actions_applied as Array<{ status: string }>) {
        assert.equal(action.status, 'applied');
      }

      const updatedRule = getAutomationRule(rule.id)!;
      assert.equal(updatedRule.trigger_count, 1);
      assert.ok(updatedRule.last_triggered_at !== null);

      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].account_id, 'default');
      assert.equal(emitted[0].chat_jid, JID);
      assert.equal(emitted[0].data.rule_id, rule.id);
      assert.equal(emitted[0].data.rule_name, 'Invoice triage');
      assert.equal(emitted[0].data.trigger, 'message.received');

      // Same message id again: deduplicated, no new run, no second event.
      emitLiveMessageEvent(inboundMessage('auto-msg-1', 'INVOICE duplicated'));
      assert.equal(listAutomationRuns({ ruleId: rule.id }).length, 1);
      assert.equal(getAutomationRule(rule.id)?.trigger_count, 1);
      assert.equal(emitted.length, 1);

      // Non-matching text, group chats and outbound messages do not match this rule.
      emitLiveMessageEvent(inboundMessage('auto-msg-2', 'Hello there'));
      emitAppEvent('message.received', {
        account_id: 'default',
        chat_jid: GROUP_JID,
        data: {
          message_id: 'auto-grp-1',
          text: 'INVOICE in group',
          sender_name: 'Bob',
          sender_jid: '15550009999@s.whatsapp.net',
          is_group: true,
        },
      });
      emitAppEvent('message.sent', {
        account_id: 'default',
        chat_jid: JID,
        data: { message_id: 'auto-out-1', text: 'INVOICE sent', sender_name: 'Me' },
      });
      assert.equal(listAutomationRuns({ ruleId: rule.id }).length, 1);
      assert.equal(getAutomationRule(rule.id)?.trigger_count, 1);
      assert.equal(emitted.length, 1);
    } finally {
      off();
    }
  });

  it('supports outbound triggers, account filters, has_media conditions and disabling', () => {
    const outboundRule = createAutomationRule({
      name: 'Outbound invoice',
      accountId: 'default',
      triggerType: 'message_sent',
      conditions: { text_contains: ['invoice'] },
      actions: [{ type: 'mute_chat' }],
    });
    emitAppEvent('message.sent', {
      account_id: 'default',
      chat_jid: JID,
      data: { message_id: 'sent-auto-1', text: 'Invoice sent', sender_name: 'Me' },
    });
    assert.equal(getChatWorkflow('default', JID).muted, true);
    assert.equal(listAutomationRuns({ ruleId: outboundRule.id }).length, 1);

    // Disabled rules no longer run.
    updateChatWorkflow('default', JID, { muted: false });
    updateAutomationRule(outboundRule.id, { enabled: false });
    emitAppEvent('message.sent', {
      account_id: 'default',
      chat_jid: JID,
      data: { message_id: 'sent-auto-2', text: 'Invoice sent again', sender_name: 'Me' },
    });
    assert.equal(getChatWorkflow('default', JID).muted, false);
    assert.equal(listAutomationRuns({ ruleId: outboundRule.id }).length, 1);

    // Account-scoped rule ignores other accounts.
    const scoped = createAutomationRule({
      name: 'Other account only',
      accountId: 'other-account',
      triggerType: 'message_received',
      actions: [{ type: 'pin_chat' }],
    });
    emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: OTHER_JID,
      data: { message_id: 'acct-1', text: 'hello', sender_name: 'Maya' },
    });
    assert.equal(listAutomationRuns({ ruleId: scoped.id }).length, 0);

    // has_media uses the enriched live-message payload.
    const mediaRule = createAutomationRule({
      name: 'Media pin',
      accountId: 'default',
      triggerType: 'message_received',
      conditions: { has_media: true },
      actions: [{ type: 'pin_chat' }],
    });
    emitLiveMessageEvent(
      inboundMessage(
        'media-auto-1',
        '[Image]',
        JSON.stringify({ message: { imageMessage: { mimetype: 'image/jpeg' } } })
      )
    );
    assert.equal(getChatWorkflow('default', JID).pinned, true);
    assert.equal(listAutomationRuns({ ruleId: mediaRule.id }).length, 1);
  });

  it('handles skipped actions, non-no-reply reminders and dry-run tests', () => {
    const rule = createAutomationRule({
      name: 'Edge actions',
      accountId: 'default',
      triggerType: 'message_received',
      conditions: { chat_jid: OTHER_JID },
      actions: [
        { type: 'add_profile_tag', tag: 'NoProfile' },
        {
          type: 'create_reminder',
          message: 'Plain reminder for {sender_name}',
          in_minutes: 30,
          if_no_reply: false,
        },
        { type: 'set_workflow_task', text: 'Done task: {text}', status: 'done' },
        { type: 'snooze_chat', minutes: 15 },
      ],
    });
    emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: OTHER_JID,
      data: {
        message_id: 'edge-1',
        text: 'please handle',
        sender_name: 'Nina',
        sender_jid: OTHER_JID,
      },
    });
    const runs = listAutomationRuns({ ruleId: rule.id });
    assert.equal(runs.length, 1);
    const actions = runs[0].actions_applied as Array<{ type: string; status: string }>;
    assert.equal(actions[0].status, 'skipped');
    assert.equal(actions[1].status, 'applied');
    assert.equal(actions[2].status, 'applied');
    assert.equal(actions[3].status, 'applied');

    const workflow = getChatWorkflow('default', OTHER_JID);
    assert.equal(workflow.status, 'done');
    assert.equal(workflow.task, 'Done task: please handle');
    const reminder = listReminders({ accountId: 'default' }).find(
      (item) => item.message === 'Plain reminder for Nina'
    );
    assert.ok(reminder);
    assert.equal(reminder?.condition, 'time');

    // Dry-run never applies actions, writes runs or emits automation events.
    const beforeRules = getAutomationRule(rule.id)!;
    const eventCount: number[] = [];
    const off = onAppEvent((event) => {
      if (event.type === 'automation.triggered') eventCount.push(1);
    });
    try {
      const matched = testAutomationRule(rule.id, {
        text: 'please handle',
        sender_name: 'Nina',
        chat_jid: OTHER_JID,
      });
      assert.equal(matched.matched, true);
      assert.equal(matched.trigger_type, 'message_received');
      assert.equal(matched.would_apply.length, 4);
      assert.match(matched.would_apply[1], /Plain reminder for Nina/);
      assert.match(matched.note, /Dry run/);
      const notMatched = testAutomationRule(rule.id, {
        chat_jid: JID,
        text: 'different chat',
      });
      assert.equal(notMatched.matched, false);
      assert.deepEqual(notMatched.would_apply, []);
      assert.throws(() => testAutomationRule('rule_missing'), /not found/);
    } finally {
      off();
    }
    assert.equal(listAutomationRuns({ ruleId: rule.id }).length, 1);
    assert.equal(getAutomationRule(rule.id)?.trigger_count, beforeRules.trigger_count);
    assert.equal(eventCount.length, 0);
  });
});

describe('automation tools over MCP', () => {
  let tmpDir: string;
  let client: Client;
  let mcpServer: ReturnType<typeof createWhatsAppMcpServer>;

  function textOf(result: { content?: unknown }): string {
    const content = result.content as Array<{ type: string; text?: string }> | undefined;
    return content?.find((block) => block.type === 'text')?.text || '';
  }

  before(async () => {
    saveEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-automation-mcp-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.API_KEY;
    delete process.env.API_KEYS;
    delete process.env.CRM_PASSWORD;
    process.env.RATE_LIMIT_RPM = '0';
    closeDatabase();
    ensureDirectories();
    getDatabase();
    initEventBridge();
    initAutomationEngine();

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'automation-test', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), mcpServer.connect(serverTransport)]);
  });

  after(async () => {
    await client.close();
    await mcpServer.close();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it('creates, tests, updates, triggers and deletes a rule through MCP tools', async () => {
    const created = await client.callTool({
      name: 'create_automation_rule',
      arguments: {
        name: 'MCP urgent rule',
        trigger_type: 'message_received',
        conditions: { text_contains: ['urgent'] },
        actions: [{ type: 'set_workflow_task', text: 'Urgent from {sender_name}: {text}' }],
        description: 'created via MCP',
      },
    });
    assert.notEqual(created.isError, true);
    const createdPayload = JSON.parse(textOf(created)) as {
      status: string;
      rule: { rule_id: string; name: string; trigger_type: string; enabled: boolean; account_id: string };
    };
    assert.equal(createdPayload.status, 'created');
    assert.equal(createdPayload.rule.trigger_type, 'message_received');
    assert.equal(createdPayload.rule.enabled, true);
    assert.equal(createdPayload.rule.account_id, 'default');
    const ruleId = createdPayload.rule.rule_id;

    const listed = await client.callTool({ name: 'list_automation_rules', arguments: {} });
    assert.equal(JSON.parse(textOf(listed)).count, 1);

    const dryRun = await client.callTool({
      name: 'test_automation_rule',
      arguments: { rule_id: ruleId, text: 'This is URGENT', sender_name: 'Maya' },
    });
    assert.notEqual(dryRun.isError, true);
    const dryPayload = JSON.parse(textOf(dryRun)) as {
      matched: boolean;
      would_apply: string[];
    };
    assert.equal(dryPayload.matched, true);
    assert.match(dryPayload.would_apply[0], /Urgent from Maya: This is URGENT/);

    const runsBefore = await client.callTool({
      name: 'list_automation_runs',
      arguments: { rule_id: ruleId },
    });
    assert.equal(JSON.parse(textOf(runsBefore)).count, 0, 'dry-run must not record a run');

    const updated = await client.callTool({
      name: 'update_automation_rule',
      arguments: { rule_id: ruleId, enabled: false },
    });
    assert.equal(JSON.parse(textOf(updated)).rule.enabled, false);
    const reenabled = await client.callTool({
      name: 'update_automation_rule',
      arguments: { rule_id: ruleId, enabled: true },
    });
    assert.equal(JSON.parse(textOf(reenabled)).rule.enabled, true);

    emitAppEvent('message.received', {
      account_id: 'default',
      chat_jid: JID,
      data: {
        message_id: 'mcp-auto-1',
        text: 'URGENT: call me back',
        sender_name: 'Maya',
        sender_jid: JID,
        is_group: false,
        has_media: false,
      },
    });
    const runsAfter = await client.callTool({
      name: 'list_automation_runs',
      arguments: { rule_id: ruleId },
    });
    const runsPayload = JSON.parse(textOf(runsAfter)) as {
      count: number;
      runs: Array<{ event_key: string; actions_applied: Array<{ status: string }> }>;
    };
    assert.equal(runsPayload.count, 1);
    assert.equal(runsPayload.runs[0].event_key, 'message.received:mcp-auto-1');
    assert.equal(runsPayload.runs[0].actions_applied[0].status, 'applied');
    assert.equal(
      getChatWorkflow('default', JID).task,
      'Urgent from Maya: URGENT: call me back'
    );

    const invalid = await client.callTool({
      name: 'create_automation_rule',
      arguments: { name: 'Invalid', actions: [{ type: 'send_message', text: 'nope' }] },
    });
    assert.equal(invalid.isError, true);
    assert.match(textOf(invalid), /Invalid option|Unknown action|invalid/i);

    const deleted = await client.callTool({
      name: 'delete_automation_rule',
      arguments: { rule_id: ruleId },
    });
    assert.notEqual(deleted.isError, true);
    assert.equal(JSON.parse(textOf(deleted)).status, 'deleted');
    const afterDelete = await client.callTool({ name: 'list_automation_rules', arguments: {} });
    assert.equal(JSON.parse(textOf(afterDelete)).count, 0);
  });
});
