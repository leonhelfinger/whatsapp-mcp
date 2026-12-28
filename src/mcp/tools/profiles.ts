import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isDemoMode } from '../../config.js';
import { findChat, getChatHistory, normalizePhoneNumber } from '../../db/index.js';
import {
  CORE_PROFILE_LABELS,
  listProfiles,
  rebuildContactProfile,
  resolveAndGetProfile,
  upsertProfileSmartMerge,
} from '../../profiles/index.js';
import { listDraftEdits } from '../../outbound-drafts.js';
import {
  errorToolResult,
  formatMessageForMcp,
  getReactionSummaries,
  jsonToolResult,
  safeIsoDate,
  type McpToolContext,
} from '../formatters.js';

export function registerProfileTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'get_contact_profile',
    'Fetches the full contact or group profile (labels, relationship, bio/facts, communication style, preferred languages, ongoing topics, writing guidelines, pinned notes, sample replies, and style metrics). Auto-builds a baseline profile if none exists.',
    {
      identifier: z.string().describe('Contact name, group title, phone number, or WhatsApp JID'),
      account: ctx.accountParam,
    },
    async ({ identifier, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const concreteAcct = acctId === 'all' ? undefined : acctId;
        let profile = resolveAndGetProfile(identifier, concreteAcct);
        if (!profile && !isDemoMode()) {
          profile = rebuildContactProfile(identifier, {
            markNeedsAiRefresh: true,
            accountId: concreteAcct || 'default',
          }).profile;
        }
        if (!profile) {
          return jsonToolResult({
            query: identifier,
            profile: null,
            note: `No contact, group, or message history found matching "${identifier}".`,
          });
        }
        return jsonToolResult({
          profile,
          available_core_labels: CORE_PROFILE_LABELS,
        });
      } catch (err) {
        return errorToolResult('Error fetching profile', err);
      }
    }
  );

  server.tool(
    'update_contact_profile',
    'Creates or updates a contact/group profile using smart structured merge. Preserves user-pinned labels and pinned notes unless allow_overwrite_pinned is explicitly true.',
    {
      identifier: z.string().describe('Contact name, group title, phone number, or WhatsApp JID'),
      display_name: z.string().optional().describe('Preferred display name'),
      core_labels: z
        .array(z.string())
        .optional()
        .describe('Core labels from: Friend, Work, Family, Community, Travel, Acquaintance, Group'),
      custom_tags: z.array(z.string()).optional().describe('Custom descriptive tags'),
      relationship: z
        .string()
        .optional()
        .describe('Relationship & role (e.g. "Product designer and weekend climbing partner")'),
      bio_and_facts: z
        .string()
        .optional()
        .describe('Concise bio, key facts, interests, work/study context (written in English)'),
      communication_style: z
        .string()
        .optional()
        .describe('Communication style & tone guide (emoji habits, formality, humor, length)'),
      preferred_languages: z
        .string()
        .optional()
        .describe('Preferred language(s), dialect, and slang (e.g. "English + casual German")'),
      ongoing_topics: z
        .array(z.string())
        .optional()
        .describe('Rolling list of ongoing topics, open loops, and recent events'),
      writing_guidelines: z
        .string()
        .optional()
        .describe("Explicit Do's and Don'ts for writing naturally to this person"),
      sample_replies: z
        .array(z.string())
        .optional()
        .describe('3-5 real sample replies from you to this contact'),
      group_context: z
        .string()
        .optional()
        .describe('Group context/members or shared groups for this individual'),
      shared_details: z
        .array(
          z.object({
            type: z.enum(['bank', 'address', 'email', 'phone', 'id_doc', 'link', 'other']),
            label: z.string(),
            value: z.string(),
            note: z.string().optional(),
          })
        )
        .optional()
        .describe('Structured shared bank accounts, addresses, emails, phone numbers, IDs, or links'),
      pinned_notes: z
        .string()
        .optional()
        .describe('Locked/pinned manual notes (only updated if allow_overwrite_pinned is true)'),
      pinned_labels: z
        .array(z.string())
        .optional()
        .describe('Locked/pinned labels (only updated if allow_overwrite_pinned is true)'),
      allow_overwrite_pinned: z
        .boolean()
        .optional()
        .default(false)
        .describe('Set true only when explicitly updating pinned_notes or pinned_labels'),
      account: ctx.accountParam,
    },
    async (args) => {
      try {
        const acctId = ctx.resolveAcct(args.account);
        const concreteAcct = acctId === 'all' ? 'default' : acctId;
        const existing = resolveAndGetProfile(args.identifier, concreteAcct);
        const chat = findChat(args.identifier, concreteAcct);
        const targetJid =
          existing?.jid ||
          chat?.jid ||
          (args.identifier.includes('@')
            ? args.identifier
            : normalizePhoneNumber(args.identifier, concreteAcct).jid);

        const updated = upsertProfileSmartMerge({
          account_id: existing?.account_id || concreteAcct,
          jid: targetJid,
          display_name: args.display_name,
          phone_number: chat?.phone_number || existing?.phone_number || null,
          core_labels: args.core_labels,
          custom_tags: args.custom_tags,
          relationship: args.relationship,
          bio_and_facts: args.bio_and_facts,
          communication_style: args.communication_style,
          preferred_languages: args.preferred_languages,
          ongoing_topics: args.ongoing_topics,
          writing_guidelines: args.writing_guidelines,
          sample_replies: args.sample_replies,
          group_context: args.group_context,
          shared_details: args.shared_details,
          pinned_notes: args.pinned_notes,
          pinned_labels: args.pinned_labels,
          allow_overwrite_pinned: args.allow_overwrite_pinned,
          is_ai_update: true,
        });

        return jsonToolResult({
          status: 'updated',
          profile: updated,
        });
      } catch (err) {
        return errorToolResult('Error updating profile', err);
      }
    }
  );

  server.tool(
    'list_contact_profiles',
    'Lists and searches contact and group profiles. Filter by label, query, group vs 1-on-1, or needs_ai_refresh=true.',
    {
      label: z.string().optional().describe('Filter by core label or custom tag (e.g. "Work", "Friend")'),
      query: z.string().optional().describe('Free-text search across name, bio, topics, tags, and notes'),
      is_group: z.boolean().optional().describe('Filter to groups (true) or 1-on-1 contacts (false)'),
      needs_ai_refresh: z
        .boolean()
        .optional()
        .describe('Filter to profiles waiting for AI enrichment'),
      limit: z.number().optional().default(50).describe('Max profiles to return (default: 50, max: 500)'),
      account: ctx.accountParam,
    },
    async ({ label, query, is_group, needs_ai_refresh, limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const profiles = listProfiles({
          account_id: acctId,
          label,
          query,
          is_group,
          needs_ai_refresh,
          limit,
        });
        return jsonToolResult({
          count: profiles.length,
          available_core_labels: CORE_PROFILE_LABELS,
          profiles: profiles.map((p) => ({
            account_id: p.account_id,
            jid: p.jid,
            display_name: p.display_name,
            is_group: p.is_group,
            labels: Array.from(new Set([...p.pinned_labels, ...p.core_labels, ...p.custom_tags])),
            relationship: p.relationship,
            preferred_languages: p.preferred_languages,
            ongoing_topics: p.ongoing_topics.slice(0, 4),
            pending_new_messages: p.pending_new_messages,
            needs_ai_refresh: p.needs_ai_refresh,
            updated_at: safeIsoDate(p.updated_at),
          })),
        });
      } catch (err) {
        return errorToolResult('Error listing profiles', err);
      }
    }
  );

  server.tool(
    'rebuild_contact_profile',
    'Re-analyzes chat history (including shared groups for individuals) to recompute statistical style metrics and sample replies, returning the updated baseline profile plus recent messages.',
    {
      identifier: z.string().describe('Contact name, group title, phone number, or WhatsApp JID'),
      account: ctx.accountParam,
    },
    async ({ identifier, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const concreteAcct = acctId === 'all' ? 'default' : acctId;
        const { profile, recentMessages } = rebuildContactProfile(identifier, {
          markNeedsAiRefresh: true,
          accountId: concreteAcct,
        });
        if (!profile) {
          return jsonToolResult({
            status: 'not_found',
            query: identifier,
            note: `Could not find any chat or messages for "${identifier}".`,
          });
        }
        const reactionSummaries = getReactionSummaries(recentMessages);
        return jsonToolResult({
          status: 'rebuilt_baseline',
          profile,
          recent_messages_for_ai_analysis: recentMessages.map((m) =>
            formatMessageForMcp(m, profile.display_name, reactionSummaries)
          ),
          next_step:
            'Review the recent_messages_for_ai_analysis and call update_contact_profile with enriched relationship, bio_and_facts, communication_style, preferred_languages, ongoing_topics, writing_guidelines, and labels.',
        });
      } catch (err) {
        return errorToolResult('Error rebuilding profile', err);
      }
    }
  );

  server.tool(
    'get_writing_brief',
    'All-in-one drafting brief for writing naturally to a contact or group. Returns full profile, pinned notes, writing guidelines, real sample replies, style metrics, recent messages, and recent human edits to outbound drafts as few-shot style signals.',
    {
      identifier: z.string().describe('Contact name, group title, phone number, or WhatsApp JID'),
      recent_limit: z
        .number()
        .optional()
        .default(20)
        .describe('Number of recent messages to include (default: 20, max: 50)'),
      account: ctx.accountParam,
    },
    async ({ identifier, recent_limit, account }) => {
      try {
        const acctId = ctx.resolveAcct(account);
        const concreteAcct = acctId === 'all' ? undefined : acctId;
        let profile = resolveAndGetProfile(identifier, concreteAcct);
        if (!profile && !isDemoMode()) {
          profile = rebuildContactProfile(identifier, {
            markNeedsAiRefresh: true,
            accountId: concreteAcct || 'default',
          }).profile;
        }
        const effectiveLimit = Math.min(Math.max(1, recent_limit || 20), 50);
        const { chat, messages } = getChatHistory(
          profile?.jid || identifier,
          effectiveLimit,
          profile?.account_id || concreteAcct
        );
        const reactionSummaries = getReactionSummaries(messages);
        const targetAccountId = profile?.account_id || chat?.account_id || 'default';
        const targetJid = profile?.jid || chat?.jid || null;
        const draftEdits = targetJid ? listDraftEdits(targetAccountId, targetJid, 5) : [];

        return jsonToolResult({
          target: {
            account_id: profile?.account_id || chat?.account_id || 'default',
            jid: profile?.jid || chat?.jid || null,
            display_name: profile?.display_name || chat?.name || null,
            is_group: profile?.is_group ?? (chat?.jid ? chat.jid.endsWith('@g.us') : false),
          },
          profile: profile || null,
          writing_checklist: {
            preferred_languages: profile?.preferred_languages || 'Match the language of recent messages',
            communication_style: profile?.communication_style || null,
            writing_guidelines: profile?.writing_guidelines || null,
            pinned_notes: profile?.pinned_notes || null,
            shared_details: profile?.shared_details || [],
            sample_replies_from_me: profile?.sample_replies || [],
          },
          recent_messages: messages.map((m) =>
            formatMessageForMcp(m, profile?.display_name || chat?.name, reactionSummaries)
          ),
          recent_human_edits: draftEdits.map((edit) => ({
            original_draft: edit.original_text,
            sent_version: edit.final_text,
            edited_at: new Date(edit.created_at).toISOString(),
          })),
          recent_human_edits_note:
            draftEdits.length > 0
              ? 'These are edits the human made to agent drafts before sending. Match the direction of those changes without copying the content.'
              : undefined,
        });
      } catch (err) {
        return errorToolResult('Error building writing brief', err);
      }
    }
  );
}
