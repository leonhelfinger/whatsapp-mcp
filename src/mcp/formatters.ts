import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeMessageContent, type proto } from '@whiskeysockets/baileys';
import type { z } from 'zod';
import type { ApiScope } from '../api-keys.js';
import { getPublicUrl } from '../config.js';
import { getDatabase } from '../db/index.js';
import type { ChatMessage, FormattedMessage } from '../types.js';

export interface McpToolContext {
  resolveAcct: (account?: string) => string;
  accountParam: z.ZodOptional<z.ZodString>;
  /** Label of the API key that opened this MCP session (for audit attribution). */
  authLabel: string;
  /** Effective scopes of that key; admin can bypass quiet hours when explicitly asked. */
  authScopes: ApiScope[];
}

export function jsonToolResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function errorToolResult(prefix: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: `${prefix}: ${message}`,
      },
    ],
  };
}

export function safeIsoDate(ts?: number | string | null): string | null {
  if (ts === null || ts === undefined || ts === '') return null;
  const num = Number(ts);
  if (isNaN(num) || num <= 0) return null;
  try {
    const d = new Date(num);
    return isNaN(d.getTime()) ? null : d.toISOString();
  } catch {
    return null;
  }
}

interface ReactionSourceRow {
  account_id: string | null;
  sender_jid: string | null;
  sender_name: string | null;
  from_me: number;
  timestamp: number;
  text: string | null;
  raw_json: string | null;
}

function parseStoredReaction(row: ReactionSourceRow): { targetId: string | null; emoji: string } | null {
  if (row.raw_json) {
    try {
      const parsed = JSON.parse(row.raw_json) as { message?: proto.IMessage };
      const content = normalizeMessageContent(parsed.message) || parsed.message;
      if (content?.reactionMessage) {
        return {
          targetId: content.reactionMessage.key?.id || null,
          emoji: content.reactionMessage.text || '',
        };
      }
    } catch {
      // Fall through to the text representation below.
    }
  }

  const text = row.text || '';
  const match = /^\[(?:Reaction: ([\s\S]*?) on msg|Removed reaction on msg) (.+)\]$/.exec(text);
  if (!match) return null;
  return { emoji: match[1] || '', targetId: match[2] };
}

export type ReactionSummaryMap = Map<string, NonNullable<FormattedMessage['reactions']>>;

function reactionSummaryKey(accountId: string | null | undefined, messageId: string): string {
  return `${accountId || 'default'}\u0000${messageId}`;
}

/**
 * Collapse all stored reaction events for the given messages to their current
 * state: the latest reaction per sender wins, and an empty reaction means
 * removed. One query covers a whole tool result (messages must carry their
 * account_id and chat_jid, as every ChatMessage query returns `SELECT *`).
 */
export function getReactionSummaries(messages: ChatMessage[]): ReactionSummaryMap {
  const summaries: ReactionSummaryMap = new Map();
  if (messages.length === 0) return summaries;

  const wantedIds = new Set(
    messages.map((message) => reactionSummaryKey(message.account_id, message.id))
  );

  try {
    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT account_id, sender_jid, sender_name, from_me, timestamp, text, raw_json
           FROM messages
          WHERE text LIKE '[Reaction%' OR text LIKE '[Removed reaction%'
          ORDER BY timestamp ASC, rowid ASC`
      )
      .all() as ReactionSourceRow[];

    const latestByTarget = new Map<
      string,
      Map<string, { row: ReactionSourceRow; emoji: string }>
    >();
    for (const row of rows) {
      const reaction = parseStoredReaction(row);
      if (!reaction?.targetId) continue;
      const targetKey = reactionSummaryKey(row.account_id, reaction.targetId);
      if (!wantedIds.has(targetKey)) continue;
      let bySender = latestByTarget.get(targetKey);
      if (!bySender) {
        bySender = new Map();
        latestByTarget.set(targetKey, bySender);
      }
      const senderKey = row.from_me ? 'me' : row.sender_jid || 'unknown';
      bySender.set(senderKey, { row, emoji: reaction.emoji });
    }

    for (const [targetId, bySender] of latestByTarget) {
      const current = [...bySender.values()]
        .filter((entry) => entry.emoji !== '')
        .map((entry) => ({
          emoji: entry.emoji,
          sender_jid: entry.row.sender_jid,
          sender_name: entry.row.sender_name,
          from_me: Boolean(entry.row.from_me),
          timestamp:
            safeIsoDate(entry.row.timestamp) || new Date(entry.row.timestamp).toISOString(),
          timestamp_ms: entry.row.timestamp,
        }));
      if (current.length > 0) summaries.set(targetId, current);
    }
  } catch {
    // Reaction summaries are best-effort; never fail message reads over them.
  }

  return summaries;
}

export function formatMessageForMcp(
  m: ChatMessage,
  chatName?: string | null,
  reactionSummaries?: ReactionSummaryMap
): FormattedMessage {
  let mediaType: FormattedMessage['media_type'] = 'text';
  let pollDetails: FormattedMessage['poll_details'];
  let reactionDetails: FormattedMessage['reaction_details'];
  let mediaInfo: FormattedMessage['media_info'];
  let hasMedia = false;

  if (m.raw_json) {
    try {
      const parsed = JSON.parse(m.raw_json) as { message?: proto.IMessage };
      const content = normalizeMessageContent(parsed.message) || parsed.message;
      if (content) {
        if (content.imageMessage) {
          mediaType = 'image';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.imageMessage.mimetype || 'image/jpeg',
            file_size: Number(content.imageMessage.fileLength) || undefined,
            width: content.imageMessage.width || undefined,
            height: content.imageMessage.height || undefined,
          };
        } else if (content.videoMessage) {
          mediaType = 'video';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.videoMessage.mimetype || 'video/mp4',
            file_size: Number(content.videoMessage.fileLength) || undefined,
            seconds: content.videoMessage.seconds || undefined,
          };
        } else if (content.audioMessage) {
          mediaType = 'audio';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.audioMessage.mimetype || 'audio/ogg',
            seconds: content.audioMessage.seconds || undefined,
            is_voice_note: Boolean(content.audioMessage.ptt),
          };
        } else if (content.documentMessage) {
          mediaType = 'document';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.documentMessage.mimetype || 'application/octet-stream',
            file_size: Number(content.documentMessage.fileLength) || undefined,
            filename: content.documentMessage.fileName || undefined,
          };
        } else if (content.stickerMessage) {
          mediaType = 'sticker';
          hasMedia = true;
          mediaInfo = {
            mimetype: content.stickerMessage.mimetype || 'image/webp',
          };
        } else if (content.reactionMessage) {
          mediaType = 'reaction';
          const targetId = content.reactionMessage.key?.id;
          let targetSender: string | null = null;
          let targetSnippet: string | null = null;
          if (targetId) {
            try {
              const db = getDatabase();
              const targetRow = db
                .prepare(
                  'SELECT sender_name, text FROM messages WHERE id = ? AND account_id = ?'
                )
                .get(targetId, m.account_id || 'default') as
                | { sender_name: string | null; text: string | null }
                | undefined;
              if (targetRow) {
                targetSender = targetRow.sender_name || null;
                targetSnippet = targetRow.text ? targetRow.text.slice(0, 50) : null;
              }
            } catch {
              // Ignore target lookup failures
            }
          }
          reactionDetails = {
            emoji: content.reactionMessage.text || '',
            target_message_id: targetId || null,
            target_sender: targetSender,
            target_snippet: targetSnippet,
          };
        } else {
          const poll =
            content.pollCreationMessage ||
            content.pollCreationMessageV2 ||
            content.pollCreationMessageV3;
          if (poll?.name) {
            mediaType = 'poll';
            pollDetails = {
              question: poll.name,
              options: (poll.options || []).map((o) => o.optionName || ''),
              selectable_count: poll.selectableOptionsCount || 1,
            };
          } else if (content.locationMessage) {
            mediaType = 'location';
          } else if (content.contactMessage || content.contactsArrayMessage) {
            mediaType = 'contact';
          }
        }
      }
    } catch {
      // Fall back to plain message fields when raw_json cannot be parsed
    }
  }

  const formatted: FormattedMessage = {
    id: m.id,
    account_id: m.account_id || 'default',
    chat_jid: m.chat_jid,
    chat_name: chatName || null,
    sender_jid: m.sender_jid,
    sender_name: m.sender_name,
    phone_number: m.phone_number,
    text: m.text,
    from_me: Boolean(m.from_me),
    media_type: mediaType,
    has_media: hasMedia,
    media_url: hasMedia
      ? `${getPublicUrl()}/media/${encodeURIComponent(m.id)}?account_id=${encodeURIComponent(
          m.account_id || 'default'
        )}`
      : undefined,
    poll_details: pollDetails,
    reaction_details: reactionDetails,
    media_info: mediaInfo,
    timestamp: safeIsoDate(m.timestamp) || new Date().toISOString(),
    timestamp_ms: m.timestamp,
  };

  if (mediaType !== 'reaction') {
    const reactions = reactionSummaries
      ? reactionSummaries.get(reactionSummaryKey(m.account_id, m.id))
      : getReactionSummaries([m]).get(reactionSummaryKey(m.account_id, m.id));
    if (reactions) formatted.reactions = reactions;
  }

  return formatted;
}

export const MCP_SERVER_INSTRUCTIONS = `You are connected to a WhatsApp Remote MCP Server with an automatic Contact & Group Profile System.

MANDATORY WORKFLOW RULES:
1. BEFORE DRAFTING OR SENDING ANY MESSAGE:
   - Always call \`get_writing_brief\` for the target contact or group first.
   - Mirror the user's exact communication style, preferred language/dialect/slang, emoji habits, capitalization, message length, explicit writing guidelines (Do's & Don'ts), pinned notes, and real sample replies.
   - Never violate \`pinned_notes\` or \`pinned_labels\`.

2. AUTOMATIC PROFILE MAINTENANCE AFTER READING MESSAGES:
   - Whenever you read messages via \`get_chat_history\` or \`get_unread_messages\`, check the attached \`contact_profile\`.
   - If \`needs_ai_refresh\` is true (or if \`relationship\`, \`bio_and_facts\`, or \`writing_guidelines\` are empty/outdated based on newly read messages), call \`update_contact_profile\` to enrich and update the profile.
   - Write profile metadata (\`bio_and_facts\`, \`relationship\`, \`communication_style\`, \`writing_guidelines\`) in English while recording the contact's \`preferred_languages\`.
   - Never pass \`allow_overwrite_pinned: true\` unless the user explicitly asks to edit pinned notes or pinned labels.
   - Extract shared bank accounts, addresses, emails, phone numbers, IDs, or key links into \`shared_details\`.
   - Keep \`ongoing_topics\` concise and current.

3. VIEWING ATTACHMENTS AND REACTING:
   - Call \`view_media\` with a message id to actually see its attachment (image, sticker, voice note/audio, full video, full PDF, or document).
   - Call \`send_reaction\` with a message id and a single emoji to react to it; pass an empty emoji string to remove your reaction.
   - \`send_media\` sends an image, video, audio or document from a local path or http(s) URL. Both send tools accept \`reply_to_message_id\` to quote a message from the same chat.

4. ACCOUNTS:
   - All linked WhatsApp accounts share this one MCP URL. Call \`list_whatsapp_accounts\` to see them, then pass \`account\` (account id, label, phone number, or "all" on read tools) to any tool.
   - When \`account\` is omitted, tools use the primary account. Sending tools need one specific account.

5. DRAFTING, CONFIRMATION AND SCOPED KEYS:
   - When a direct \`send_whatsapp_message\` or \`send_media\` call returns \`status: "confirmation_required"\`, NOTHING was sent. A draft was created instead: show it to the user, and only after they approve call \`send_outbound_draft\` with \`confirm: true\` (you may also pass \`text\` / \`caption\` to send an edited version).
   - You can always use \`create_outbound_draft\` first for sensitive or high-stakes replies. \`send_outbound_draft\` without \`confirm: true\` only returns a preview.
   - Humans can review and approve drafts in the CRM's Outbound Approvals view. Edits made there are recorded and appear in \`get_writing_brief\` as \`recent_human_edits\` few-shot signals.
   - API keys can be scoped (read, draft, send, admin). A tool that needs a scope your key lacks returns a "Permission denied" error naming the missing scope; ask the operator rather than retrying.

6. QUIET HOURS, SCHEDULING AND REMINDERS:
   - If \`send_whatsapp_message\` or \`send_media\` returns \`status: "queued"\`, the message was NOT lost: it is in the durable outbox (quiet hours or a transient failure) and will be delivered automatically. Use \`list_outbox\` to inspect the queue and \`cancel_outbox_item\` if plans change.
   - Use \`schedule_message\` for future sends (it respects quiet hours) and \`create_reminder\` for follow-ups, including \`if_no_reply\` reminders tied to a chat.
   - Reminders do not send WhatsApp messages themselves; \`get_inbox\` lists due reminders as \`due_reminders\` for you to act on or complete.

7. PUSH SUBSCRIPTIONS AND WEBHOOKS:
   - If your client handles MCP \`notifications/message\`, call \`subscribe_events\` to receive matching events (default \`message.received\`) pushed by the server instead of polling \`wait_for_messages\`; \`unsubscribe_events\` stops them. Notifications use logger \`whatsapp-mcp\` and \`data.event: "whatsapp_event"\`.
   - Admin keys can register signed HTTP webhooks with \`create_webhook\` for events such as \`message.received\`, \`draft.sent\`, \`outbox.failed\`, \`reminder.due\` and \`task.created\`. Verify \`X-Webhook-Signature\` as \`sha256=HMAC-SHA256("<X-Webhook-Timestamp>.<raw body>")\` using the endpoint secret.

8. THREAD TASKS AND ANALYTICS:
   - \`create_task\` attaches a task to a chat (multiple tasks per chat, optional due date/assignee); use \`list_tasks\` (default active/open, overdue first), \`update_task\`, \`complete_task\` and \`delete_task\`. \`get_inbox\` includes \`open_tasks\`, \`open_tasks_count\` and \`overdue_tasks_count\`.
   - \`get_analytics\` summarizes message volume by day, first-response times, awaiting/stale chats, busiest chats, profile AI-refresh queue, outbox/draft/reminder counts and health-snapshot history for a period.

9. AUTOMATION RULES:
   - Admin keys can create event-driven rules with \`create_automation_rule\`: triggers \`message_received\` or \`message_sent\`; AND conditions \`text_contains\`, \`text_matches\`, \`chat_jid\`/\`chat_contains\`, \`sender_jid\`/\`sender_contains\`, \`is_group\`, \`has_media\`; actions \`set_workflow_task\`, \`pin_chat\`, \`mute_chat\`, \`snooze_chat\`, \`add_profile_tag\`, \`create_reminder\`.
   - Rules never send WhatsApp messages and never run automatically on historical messages. Use \`test_automation_rule\` to dry-run, \`list_automation_runs\` to audit, and \`update_automation_rule\` to disable instead of deleting.

10. SEMANTIC MEMORY:
   - \`semantic_search\` finds messages and saved conversation memories that sound like a natural-language query (for example "complaint about a late delivery") when exact keywords are unknown. Default embeddings are offline hashed n-gram vectors; an OpenAI-compatible endpoint can be configured by the operator. Use \`min_score\` to tune precision, \`kinds\` to search messages or memories only, and \`chat\`/\`account\` to scope results.
   - Each search auto-indexes up to 200 recent unindexed items. If \`remaining_messages\`/\`remaining_memories\` are non-zero, call \`index_semantic_memory\` (draft scope) to backfill. Conversation summaries remain available via \`get_conversation_digest\`.`;

export type ToolRegistrar = (server: McpServer, ctx: McpToolContext) => void;
