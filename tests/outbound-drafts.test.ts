import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import {
  approveOutboundDraft,
  cancelOutboundDraft,
  createOutboundDraft,
  getOutboundDraft,
  listDraftEdits,
  listOutboundDrafts,
  markOutboundDraftSent,
  rejectOutboundDraft,
  updateOutboundDraft,
} from '../src/outbound-drafts.js';
import { sendOutboundDraft } from '../src/outbound-draft-send.js';
import { listOutboundAudit } from '../src/outbound-controls.js';
import { rebuildContactProfile } from '../src/profiles/index.js';
import type { SendWhatsAppMediaInput, SendWhatsAppMediaResult } from '../src/whatsapp/index.js';

const JID = '15550001111@s.whatsapp.net';

function fakeTextResult(accountId: string, messageId: string, recipient: string) {
  return {
    success: true,
    accountId,
    messageId,
    recipient,
    timestamp: Date.now(),
  };
}

describe('outbound draft store', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-drafts-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.OUTBOUND_DRAFT_TTL_MS;
    closeDatabase();
    ensureDirectories();
    getDatabase();
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('creates drafts with the original text and expires them after the TTL', () => {
    const now = 1_800_000_000_000;
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Hello there',
      createdBy: 'drafter-key',
      now,
      ttlMs: 60_000,
    });
    assert.match(draft.id, /^draft_[a-f0-9]+$/);
    assert.equal(draft.status, 'pending');
    assert.equal(draft.original_body, 'Hello there');
    assert.equal(draft.final_body, 'Hello there');
    assert.equal(draft.edited, false);
    assert.equal(draft.recipient_jid, JID);
    assert.equal(draft.expires_at, now + 60_000);

    assert.equal(getOutboundDraft(draft.id, now + 59_999)?.status, 'pending');

    const fresh = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      kind: 'text',
      body: 'second',
      now,
    });
    assert.equal(listOutboundDrafts({ status: 'pending', now: now + 1 }).length, 2);
    assert.ok(listOutboundDrafts({ status: 'pending', now: now + 1 }).some((d) => d.id === fresh.id));
    assert.equal(getOutboundDraft(draft.id, now + 60_000)?.status, 'expired');
    const afterExpiry = listOutboundDrafts({ status: 'pending', now: now + 60_001 });
    assert.equal(afterExpiry.length, 1);
    assert.equal(afterExpiry[0].id, fresh.id);
  });

  it('validates text vs media drafts', () => {
    assert.throws(
      () => createOutboundDraft({ accountId: 'default', recipient: JID, kind: 'text', body: '   ' }),
      /non-empty text/
    );
    assert.throws(
      () => createOutboundDraft({ accountId: 'default', recipient: JID, kind: 'media', body: 'caption' }),
      /media_type/
    );
    assert.throws(
      () =>
        createOutboundDraft({
          accountId: 'default',
          recipient: JID,
          kind: 'media',
          mediaType: 'image',
          source: '',
        }),
      /source/
    );
    const media = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      kind: 'media',
      mediaType: 'image',
      source: '/tmp/photo.jpg',
      body: 'Look at this',
    });
    assert.equal(media.kind, 'media');
    assert.equal(media.media_type, 'image');
    assert.equal(media.source, '/tmp/photo.jpg');
    assert.equal(media.body, 'Look at this');
  });

  it('keeps the original draft while editing and only records a signal on send', () => {
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Hey, want to grab coffee?',
    });
    const edited = updateOutboundDraft(draft.id, { body: 'Hey! Coffee tomorrow at 10?' });
    assert.equal(edited.original_body, 'Hey, want to grab coffee?');
    assert.equal(edited.final_body, 'Hey! Coffee tomorrow at 10?');
    assert.equal(edited.edited, true);
    assert.equal(edited.status, 'pending');

    const reverted = updateOutboundDraft(draft.id, { body: 'Hey, want to grab coffee?' });
    assert.equal(reverted.edited, false);

    updateOutboundDraft(draft.id, { body: 'Hey! Coffee tomorrow at 10?' });
    assert.equal(listDraftEdits('default', JID).length, 0, 'no signal is stored before sending');

    const sent = markOutboundDraftSent(draft.id, {
      accountId: 'default',
      messageId: 'msg-edit-1',
      finalBody: 'Hey! Coffee tomorrow at 10?',
    });
    assert.equal(sent.status, 'sent');
    assert.equal(sent.sent_message_id, 'msg-edit-1');
    assert.equal(sent.edited, true);

    const edits = listDraftEdits('default', JID);
    assert.equal(edits.length, 1);
    assert.equal(edits[0].original_text, 'Hey, want to grab coffee?');
    assert.equal(edits[0].final_text, 'Hey! Coffee tomorrow at 10?');
    assert.equal(edits[0].draft_id, draft.id);

    assert.throws(() => updateOutboundDraft(draft.id, { body: 'too late' }), /can no longer be edited/);
  });

  it('supports approve, reject and cancel transitions', () => {
    const a = createOutboundDraft({ accountId: 'default', recipient: JID, kind: 'text', body: 'A' });
    const pending = approveOutboundDraft(a.id, 'crm-session');
    assert.equal(pending.status, 'approved');
    assert.equal(pending.approved_by, 'crm-session');
    assert.throws(() => approveOutboundDraft(cancelOutboundDraft(a.id).id, 'crm-session'), /cannot be approved/);

    const b = createOutboundDraft({ accountId: 'default', recipient: JID, kind: 'text', body: 'B' });
    const rejected = rejectOutboundDraft(b.id, 'crm-session', 'Not appropriate');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.error, 'Not appropriate');
    assert.throws(() => approveOutboundDraft(b.id, 'crm-session'), /cannot be approved/);

    const c = createOutboundDraft({ accountId: 'default', recipient: JID, kind: 'text', body: 'C' });
    markOutboundDraftSent(c.id, { accountId: 'default', messageId: 'msg-c' });
    assert.throws(() => cancelOutboundDraft(c.id), /already sent/);
    assert.equal(cancelOutboundDraft(cancelOutboundDraft(createOutboundDraft({
      accountId: 'default', recipient: JID, kind: 'text', body: 'D',
    }).id).id).status, 'cancelled');
  });

  it('records no edit signal when the draft is sent unchanged', () => {
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Unchanged text',
    });
    markOutboundDraftSent(draft.id, { accountId: 'default', messageId: 'msg-unchanged' });
    assert.equal(listDraftEdits('default', JID).some((edit) => edit.draft_id === draft.id), false);
  });
});

describe('shared draft send path', () => {
  let tmpDir: string;
  let sentText: Array<{ recipient: string; text: string; accountId?: string; replyId?: string }>;
  let sentMedia: Array<Record<string, unknown>>;
  let failNextText = false;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-draft-send-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();
    getDatabase();
    delete process.env.OUTBOUND_CONFIRMATION;
  });

  after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  function fakes() {
    return {
      sendText: async (
        recipient: string,
        text: string,
        accountId?: string,
        replyId?: string
      ) => {
        if (failNextText) {
          failNextText = false;
          throw new Error('socket closed while sending');
        }
        sentText.push({ recipient, text, accountId, replyId });
        return fakeTextResult(accountId || 'default', `fake-msg-${sentText.length}`, recipient);
      },
      sendMedia: async (input: SendWhatsAppMediaInput): Promise<SendWhatsAppMediaResult> => {
        sentMedia.push(input);
        return {
          success: true,
          accountId: String(input.accountIdentifier || 'default'),
          messageId: `fake-media-${sentMedia.length}`,
          recipient: String(input.recipientIdentifier),
          mediaType: input.mediaType as SendWhatsAppMediaResult['mediaType'],
          mimetype: String(input.mimetype || 'image/jpeg'),
          fileSize: 4,
          fileName: String(input.fileName || 'photo.jpg'),
          timestamp: Date.now(),
        };
      },
    };
  }

  it('returns a preview without sending until confirm is true, then records the edit and audit label', async () => {
    sentText = [];
    sentMedia = [];
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Original agent text',
      createdBy: 'assistant-key',
    });

    const preview = await sendOutboundDraft({ draftId: draft.id, actor: 'assistant-key', ...fakes() });
    assert.equal(preview.kind, 'confirmation_required');
    assert.equal(sentText.length, 0);
    assert.equal(getOutboundDraft(draft.id)?.status, 'pending');

    const sent = await sendOutboundDraft({
      draftId: draft.id,
      actor: 'assistant-key',
      confirm: true,
      bodyOverride: 'Human-approved edited text',
      ...fakes(),
    });
    assert.equal(sent.kind, 'sent');
    assert.equal(sentText.length, 1);
    assert.equal(sentText[0].recipient, JID);
    assert.equal(sentText[0].text, 'Human-approved edited text');
    assert.equal(sentText[0].accountId, 'default');
    if (sent.kind !== 'sent') assert.fail('expected sent outcome');
    assert.equal(sent.draft.status, 'sent');
    assert.equal(sent.draft.edited, true);
    assert.equal(sent.draft.sent_message_id, 'fake-msg-1');
    assert.equal(sent.result.status, 'sent');
    assert.equal(listDraftEdits('default', JID).length, 1);

    const audit = listOutboundAudit(5, 'default');
    assert.equal(audit[0].status, 'sent');
    assert.equal(audit[0].auth_label, 'assistant-key');
    assert.match(audit[0].detail || '', /edited/);
  });

  it('marks a failed send, audits it, and allows a retry after approval', async () => {
    sentText = [];
    sentMedia = [];
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Will fail first',
    });
    failNextText = true;
    await assert.rejects(
      () => sendOutboundDraft({ draftId: draft.id, actor: 'assistant-key', confirm: true, ...fakes() }),
      /socket closed/
    );
    const failed = getOutboundDraft(draft.id);
    assert.equal(failed?.status, 'failed');
    assert.match(failed?.error || '', /socket closed/);
    const failedAudit = listOutboundAudit(5, 'default')[0];
    assert.equal(failedAudit.status, 'failed');
    assert.equal(failedAudit.auth_label, 'assistant-key');

    const approved = approveOutboundDraft(draft.id, 'crm-session');
    assert.equal(approved.status, 'approved');
    const retried = await sendOutboundDraft({
      draftId: draft.id,
      actor: 'crm-session',
      approvedByCrm: true,
      ...fakes(),
    });
    assert.equal(retried.kind, 'sent');
    assert.equal(sentText.length, 1);
    assert.equal(getOutboundDraft(draft.id)?.status, 'sent');
  });

  it('sends media drafts and keeps caption edits as a signal', async () => {
    sentText = [];
    sentMedia = [];
    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'media',
      mediaType: 'image',
      source: 'https://example.test/photo.jpg',
      body: 'original caption',
      fileName: 'photo.jpg',
    });
    const sent = await sendOutboundDraft({
      draftId: draft.id,
      actor: 'assistant-key',
      confirm: true,
      bodyOverride: 'better caption',
      ...fakes(),
    });
    assert.equal(sent.kind, 'sent');
    assert.equal(sentMedia.length, 1);
    assert.equal(sentMedia[0].caption, 'better caption');
    assert.equal(sentMedia[0].mediaType, 'image');
    if (sent.kind !== 'sent') assert.fail('expected sent outcome');
    assert.equal(sent.draft.edited, true);
    assert.equal(sent.draft.sent_message_id, 'fake-media-1');
    const edits = listDraftEdits('default', JID);
    assert.ok(edits.some((edit) => edit.draft_id === draft.id && edit.final_text === 'better caption'));
  });
});

describe('draft confirmation over MCP and writing-brief edits', () => {
  let tmpDir: string;
  let client: Client;
  let mcpServer: ReturnType<typeof createWhatsAppMcpServer>;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-draft-mcp-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.OUTBOUND_CONFIRMATION;
    closeDatabase();
    ensureDirectories();
    getDatabase();

    mcpServer = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'draft-test', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), mcpServer.connect(serverTransport)]);
  });

  after(async () => {
    await client.close();
    await mcpServer.close();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
    delete process.env.OUTBOUND_CONFIRMATION;
  });

  function textOf(result: { content?: unknown }): string {
    const content = result.content as Array<{ type: string; text?: string }> | undefined;
    return content?.find((block) => block.type === 'text')?.text || '';
  }

  it('turns direct sends into drafts when OUTBOUND_CONFIRMATION=required', async () => {
    process.env.OUTBOUND_CONFIRMATION = 'required';
    try {
      const result = await client.callTool({
        name: 'send_whatsapp_message',
        arguments: { recipient_number: JID, text: 'Please do not send yet' },
      });
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(textOf(result)) as {
        status: string;
        sent: boolean;
        draft: { draft_id: string; status: string; text: string };
      };
      assert.equal(payload.status, 'confirmation_required');
      assert.equal(payload.sent, false);
      assert.equal(payload.draft.status, 'pending');
      assert.equal(payload.draft.text, 'Please do not send yet');
      const stored = getOutboundDraft(payload.draft.draft_id);
      assert.equal(stored?.status, 'pending');

      const mediaResult = await client.callTool({
        name: 'send_media',
        arguments: {
          recipient_number: JID,
          media_type: 'image',
          source: '/tmp/not-sent.jpg',
          caption: 'Not sent either',
        },
      });
      assert.notEqual(mediaResult.isError, true);
      const mediaPayload = JSON.parse(textOf(mediaResult)) as {
        status: string;
        draft: { media_type: string; caption: string };
      };
      assert.equal(mediaPayload.status, 'confirmation_required');
      assert.equal(mediaPayload.draft.media_type, 'image');
      assert.equal(mediaPayload.draft.caption, 'Not sent either');

      const reactionResult = await client.callTool({
        name: 'send_reaction',
        arguments: { message_id: 'nonexistent', emoji: '👍' },
      });
      const reactionPayload = JSON.parse(textOf(reactionResult)) as { status: string; sent: boolean };
      assert.equal(reactionPayload.status, 'confirmation_required');
      assert.equal(reactionPayload.sent, false);
    } finally {
      delete process.env.OUTBOUND_CONFIRMATION;
    }
  });

  it('surfaces recent human draft edits in get_writing_brief', async () => {
    saveMessage({
      id: 'brief-msg-1',
      account_id: 'default',
      chat_jid: JID,
      sender_jid: JID,
      sender_name: 'Maya',
      phone_number: '15550001111',
      text: 'Hey! Are we still on for tomorrow?',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 1,
      raw_json: null,
    });
    rebuildContactProfile(JID, { accountId: 'default' });

    const draft = createOutboundDraft({
      accountId: 'default',
      recipient: JID,
      recipientJid: JID,
      kind: 'text',
      body: 'Yes, looking forward to it.',
    });
    markOutboundDraftSent(draft.id, {
      accountId: 'default',
      messageId: 'brief-sent-1',
      finalBody: 'Yes! See you tomorrow at 10.',
    });

    const result = await client.callTool({
      name: 'get_writing_brief',
      arguments: { identifier: JID, recent_limit: 5 },
    });
    assert.notEqual(result.isError, true);
    const payload = JSON.parse(textOf(result)) as {
      recent_human_edits: Array<{ original_draft: string; sent_version: string }>;
      recent_human_edits_note?: string;
    };
    assert.ok(payload.recent_human_edits.length >= 1);
    const edit = payload.recent_human_edits.find(
      (entry) => entry.original_draft === 'Yes, looking forward to it.'
    );
    assert.ok(edit);
    assert.equal(edit?.sent_version, 'Yes! See you tomorrow at 10.');
    assert.match(payload.recent_human_edits_note || '', /edits the human made/i);
  });
});
