import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureDirectories } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import { formatMessageForMcp } from '../src/mcp/formatters.js';
import { createWhatsAppMcpServer } from '../src/mcp/server.js';
import { TOOL_SCOPES } from '../src/mcp/tool-scopes.js';
import type { ChatMessage } from '../src/types.js';

type Block = { type: string; text?: string; data?: string; mimeType?: string; resource?: { blob?: string; mimeType?: string } };

describe('MCP tools: view_media and send_reaction', () => {
  let tmpDir: string;
  let client: Client;
  let closeServer: () => Promise<void>;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mcp-tools-'));
    process.env.STORAGE_DIR = tmpDir;
    closeDatabase();
    ensureDirectories();

    const server = createWhatsAppMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'wa-mcp-test', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    closeServer = () => server.close();

    const mediaDir = path.join(tmpDir, 'media');
    const jid = '15550001111@s.whatsapp.net';

    const imageId = 'img-test-1';
    fs.writeFileSync(path.join(mediaDir, `${imageId}.jpg`), Buffer.from([1, 2, 3, 4]));
    saveMessage({
      id: imageId,
      account_id: 'default',
      chat_jid: jid,
      sender_jid: jid,
      sender_name: 'Maya',
      phone_number: '15550001111',
      text: '[Image (100x50)]: "test image"',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: jid, fromMe: false, id: imageId },
        message: {
          imageMessage: {
            mimetype: 'image/jpeg',
            fileLength: 4,
            width: 100,
            height: 50,
            caption: 'test image',
          },
        },
      }),
    });

    const docId = 'doc-test-1';
    fs.writeFileSync(path.join(mediaDir, 'notes.txt'), 'the whole text document\n');
    saveMessage({
      id: docId,
      account_id: 'default',
      chat_jid: jid,
      sender_jid: jid,
      sender_name: 'Maya',
      phone_number: '15550001111',
      text: '[Document: notes.txt]',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: jid, fromMe: false, id: docId },
        message: {
          documentMessage: {
            mimetype: 'text/plain',
            fileName: 'notes.txt',
            fileLength: 24,
            caption: '',
          },
        },
      }),
    });

    saveMessage({
      id: 'plain-test-1',
      account_id: 'default',
      chat_jid: jid,
      sender_jid: jid,
      sender_name: 'Maya',
      phone_number: '15550001111',
      text: 'just text, no media',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: jid, fromMe: false, id: 'plain-test-1' },
        message: { conversation: 'just text, no media' },
      }),
    });
  });

  after(async () => {
    await client.close();
    await closeServer?.();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
  });

  it('registers 72 tools including inbox workflow, recall, outbound safety, drafts, outbox, reminders, push, webhooks, tasks, analytics, automations and semantic memory', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    assert.equal(names.length, 72);
    assert.ok(names.includes('wait_for_messages'));
    assert.ok(names.includes('get_message_delivery_status'));
    assert.ok(names.includes('set_outbound_opt_out'));
    assert.ok(names.includes('list_outbound_opt_outs'));
    assert.ok(names.includes('list_outbound_audit'));
    assert.ok(names.includes('create_outbound_draft'));
    assert.ok(names.includes('send_outbound_draft'));
    assert.ok(names.includes('schedule_message'));
    assert.ok(names.includes('list_outbox'));
    assert.ok(names.includes('create_reminder'));
    assert.ok(names.includes('list_reminders'));
    assert.ok(names.includes('subscribe_events'));
    assert.ok(names.includes('unsubscribe_events'));
    assert.ok(names.includes('create_webhook'));
    assert.ok(names.includes('list_webhook_deliveries'));
    assert.ok(names.includes('create_task'));
    assert.ok(names.includes('list_tasks'));
    assert.ok(names.includes('get_analytics'));
    assert.ok(names.includes('create_automation_rule'));
    assert.ok(names.includes('test_automation_rule'));
    assert.ok(names.includes('semantic_search'));
    assert.ok(names.includes('index_semantic_memory'));
    assert.deepEqual(
      names.filter((name) => !(name in TOOL_SCOPES)),
      [],
      'every registered MCP tool must have an explicit scope classification'
    );
    assert.ok(names.includes('get_conversation_digest'));
    assert.ok(names.includes('get_message_context'));
    assert.ok(names.includes('save_conversation_memory'));
    assert.ok(names.includes('list_conversation_memories'));
    assert.ok(names.includes('get_inbox'));
    assert.ok(names.includes('update_chat_workflow'));
    assert.ok(names.includes('mark_chat_read'));
    assert.ok(names.includes('view_media'));
    assert.ok(names.includes('send_reaction'));
    assert.ok(names.includes('send_media'));

    const propertiesOf = (name: string) =>
      Object.keys(
        (tools.find((tool) => tool.name === name)?.inputSchema.properties || {}) as Record<
          string,
          unknown
        >
      );
    const mediaProps = propertiesOf('send_media');
    for (const required of [
      'recipient_number',
      'media_type',
      'source',
      'caption',
      'file_name',
      'mimetype',
      'ptt',
      'reply_to_message_id',
      'account',
    ]) {
      assert.ok(mediaProps.includes(required), `send_media is missing ${required}`);
    }
    assert.ok(propertiesOf('send_whatsapp_message').includes('reply_to_message_id'));
    for (const filter of ['chat', 'from_me', 'after', 'before']) {
      assert.ok(propertiesOf('search_messages').includes(filter));
    }
  });

  it('view_media returns an image content block for an image message', async () => {
    const result = await client.callTool({
      name: 'view_media',
      arguments: { message_id: 'img-test-1' },
    });
    const content = result.content as Block[];
    assert.ok(content.some((block) => block.type === 'image'));
    const image = content.find((block) => block.type === 'image');
    assert.equal(image?.data, Buffer.from([1, 2, 3, 4]).toString('base64'));
    assert.equal(image?.mimeType, 'image/jpeg');
    assert.ok(content.some((block) => block.type === 'resource_link'));
  });

  it('view_media returns the complete text document', async () => {
    const result = await client.callTool({
      name: 'view_media',
      arguments: { message_id: 'doc-test-1' },
    });
    const content = result.content as Block[];
    const texts = content.filter((block) => block.type === 'text');
    assert.equal(texts.length, 2);
    assert.equal(texts[1].text, 'the whole text document\n');
  });

  it('view_media errors for a message without an attachment', async () => {
    const result = await client.callTool({
      name: 'view_media',
      arguments: { message_id: 'plain-test-1' },
    });
    assert.equal(result.isError, true);
    const text = (result.content as Block[])[0].text || '';
    assert.match(text, /no downloadable media attachment/i);
  });

  it('view_media errors for a missing message id', async () => {
    const result = await client.callTool({
      name: 'view_media',
      arguments: { message_id: 'does-not-exist' },
    });
    assert.equal(result.isError, true);
  });

  it('view_media converts a voice note to an MP3 audio block when ffmpeg exists', async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is not installed');
      return;
    }

    const audioId = 'audio-test-1';
    const source = path.join(tmpDir, 'audio-test-source.ogg');
    const makeAudio = spawnSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-codec:a', 'libopus', source,
    ]);
    assert.equal(makeAudio.status, 0, 'ffmpeg should generate the sample voice note');
    fs.copyFileSync(source, path.join(tmpDir, 'media', `${audioId}.ogg`));

    const jid = '15550001111@s.whatsapp.net';
    saveMessage({
      id: audioId,
      account_id: 'default',
      chat_jid: jid,
      sender_jid: jid,
      sender_name: 'Maya',
      phone_number: '15550001111',
      text: '[Voice Note (1s)]',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: jid, fromMe: false, id: audioId },
        message: {
          audioMessage: { mimetype: 'audio/ogg', seconds: 1, ptt: true, fileLength: 9513 },
        },
      }),
    });

    const result = await client.callTool({
      name: 'view_media',
      arguments: { message_id: audioId },
    });
    const content = result.content as Block[];
    const audio = content.find((block) => block.type === 'audio');
    assert.ok(audio, 'expected an audio content block');
    assert.equal(audio?.mimeType, 'audio/mpeg');
    assert.ok(audio?.data && audio.data.length > 0);
    assert.ok(fs.existsSync(path.join(tmpDir, 'media', `${audioId}.mp3`)));
  });

  it('send_reaction validates the emoji and looks up the target message', async () => {
    const badEmoji = await client.callTool({
      name: 'send_reaction',
      arguments: { message_id: 'img-test-1', emoji: '👍👍' },
    });
    assert.equal(badEmoji.isError, true);
    assert.match((badEmoji.content as Block[])[0].text || '', /single emoji/i);

    const missing = await client.callTool({
      name: 'send_reaction',
      arguments: { message_id: 'does-not-exist', emoji: '👍' },
    });
    assert.equal(missing.isError, true);
    assert.match((missing.content as Block[])[0].text || '', /not found/i);

    const disconnected = await client.callTool({
      name: 'send_reaction',
      arguments: { message_id: 'img-test-1', emoji: '👍' },
    });
    assert.equal(disconnected.isError, true);
    assert.match((disconnected.content as Block[])[0].text || '', /not connected/i);
  });

  it('aggregates current reactions per message, with removals and latest-per-sender', () => {
    const jid = '15550001111@s.whatsapp.net';
    const base = Date.now();
    saveMessage({
      id: 'react-target-1',
      account_id: 'default',
      chat_jid: jid,
      sender_jid: jid,
      sender_name: 'Maya',
      phone_number: '15550001111',
      text: 'react to me',
      timestamp: base,
      from_me: 0,
      is_read: 0,
    });

    const addReaction = (
      id: string,
      emoji: string,
      senderJid: string,
      senderName: string,
      fromMe: number,
      ts: number
    ) => {
      const text = emoji
        ? `[Reaction: ${emoji} on msg react-target-1]`
        : '[Removed reaction on msg react-target-1]';
      saveMessage({
        id,
        account_id: 'default',
        chat_jid: jid,
        sender_jid: senderJid,
        sender_name: senderName,
        phone_number: null,
        text,
        timestamp: ts,
        from_me: fromMe,
        is_read: 1,
        raw_json: JSON.stringify({
          key: { remoteJid: jid, fromMe: Boolean(fromMe), id },
          message: {
            reactionMessage: { text: emoji, key: { remoteJid: jid, id: 'react-target-1' } },
          },
        }),
      });
    };

    addReaction('react-event-1', '👍', jid, 'Maya', 0, base + 10);
    addReaction('react-event-2', '❤️', 'me@s.whatsapp.net', 'Me', 1, base + 20);
    addReaction('react-event-3', '🎉', 'carol@s.whatsapp.net', 'Carol', 0, base + 30);
    addReaction('react-event-4', '', jid, 'Maya', 0, base + 40);

    const target = getDatabase()
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get('react-target-1') as ChatMessage;
    const formatted = formatMessageForMcp(target);

    assert.equal(formatted.account_id, 'default');
    assert.equal(formatted.reactions?.length, 2);
    assert.deepEqual(
      formatted.reactions?.map((reaction) => reaction.emoji).sort(),
      ['❤️', '🎉']
    );
    const mine = formatted.reactions?.find((reaction) => reaction.from_me);
    assert.equal(mine?.emoji, '❤️');
    assert.ok(!formatted.reactions?.some((reaction) => reaction.emoji === '👍'));

    // The reaction event message itself stays a reaction without a self-referencing summary.
    const eventRow = getDatabase()
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get('react-event-2') as ChatMessage;
    assert.equal(formatMessageForMcp(eventRow).reactions, undefined);
  });
});
