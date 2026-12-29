export interface ChatMessage {
  id: string;
  account_id?: string;
  chat_jid: string;
  sender_jid: string;
  sender_name: string | null;
  phone_number: string | null;
  text: string;
  timestamp: number;
  from_me: number; // 0 = false, 1 = true
  is_read: number; // 0 = unread, 1 = read
  raw_json?: string | null;
}

export interface ChatSummary {
  account_id?: string;
  jid: string;
  name: string | null;
  phone_number: string | null;
  last_message_text: string | null;
  last_active_time: number;
  unread_count: number;
}

export interface WhatsAppAccount {
  id: string;
  label: string;
  auth_dir: string;
  is_primary: boolean;
  phone_number: string | null;
  user_name: string | null;
  user_jid: string | null;
  created_at: number;
}

export interface WhatsAppStatus {
  accountId?: string;
  label?: string;
  isPrimary?: boolean;
  connected: boolean;
  state: 'connecting' | 'open' | 'close' | 'qr_ready';
  userJid?: string | null;
  userName?: string | null;
  phoneNumber?: string | null;
  qrCode?: string | null;
  lastConnectedTime?: number | null;
}

export type MessageMediaType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'poll'
  | 'reaction'
  | 'location'
  | 'contact';

export interface MessageReactionSummary {
  emoji: string;
  sender_jid: string | null;
  sender_name: string | null;
  from_me: boolean;
  timestamp: string;
  timestamp_ms: number;
}

export interface FormattedMessage {
  id: string;
  account_id: string;
  chat_jid: string;
  chat_name?: string | null;
  sender_jid: string;
  sender_name: string | null;
  phone_number: string | null;
  text: string;
  from_me: boolean;
  media_type: MessageMediaType;
  has_media: boolean;
  media_url?: string;
  poll_details?: {
    question: string;
    options: string[];
    selectable_count?: number;
  };
  reaction_details?: {
    emoji: string;
    target_message_id: string | null;
    target_sender?: string | null;
    target_snippet?: string | null;
  };
  /** Current reactions on this message, one entry per reacting sender. */
  reactions?: MessageReactionSummary[];
  media_info?: {
    mimetype?: string;
    file_size?: number;
    width?: number;
    height?: number;
    seconds?: number;
    filename?: string;
    is_voice_note?: boolean;
  };
  timestamp: string;
  timestamp_ms: number;
}

export const CORE_PROFILE_LABELS = [
  'Friend',
  'Work',
  'Family',
  'Community',
  'Travel',
  'Acquaintance',
  'Group',
] as const;

export type CoreProfileLabel = (typeof CORE_PROFILE_LABELS)[number];

export interface ProfileStyleMetrics {
  avg_their_msg_length: number;
  avg_my_msg_length: number;
  their_top_emojis: string[];
  my_top_emojis: string[];
  their_emoji_rate: number;
  my_emoji_rate: number;
  my_lowercase_rate: number;
  detected_languages: string[];
  total_messages: number;
  their_messages: number;
  my_messages: number;
}

export interface SharedDetailItem {
  type: 'bank' | 'address' | 'email' | 'phone' | 'id_doc' | 'link' | 'other';
  label: string;
  value: string;
  note?: string;
}

export interface ContactProfile {
  account_id?: string;
  jid: string;
  display_name: string | null;
  phone_number: string | null;
  is_group: boolean;
  /** Core category labels (e.g. Friend, Work, Family) */
  core_labels: string[];
  /** Custom AI or user-added tags */
  custom_tags: string[];
  /** Locked/pinned labels that AI must never overwrite */
  pinned_labels: string[];
  /** Relationship & role (e.g. "Product designer and weekend climbing partner") */
  relationship: string | null;
  /** Concise bio, key facts, interests, work/study context */
  bio_and_facts: string | null;
  /** Detailed communication style & tone description */
  communication_style: string | null;
  /** Preferred language(s), dialect, and slang (e.g. "English + casual German code-switching") */
  preferred_languages: string | null;
  /** Rolling list of ongoing topics, open loops, recent events */
  ongoing_topics: string[];
  /** Explicit writing guidelines: Do's and Don'ts for seamless replies */
  writing_guidelines: string | null;
  /** Locked/pinned manual notes that AI must never overwrite */
  pinned_notes: string | null;
  /** 3-5 real sample replies from you (from_me=1) to this contact */
  sample_replies: string[];
  /** Group-specific context (key members, purpose) or shared groups for individuals */
  group_context: string | null;
  /** Structured shared bank accounts, addresses, emails, phone numbers, IDs, etc. */
  shared_details: SharedDetailItem[];
  /** Auto-computed statistical style metrics */
  style_metrics: ProfileStyleMetrics | null;
  /** Whether this contact/chat is hidden/ignored in the UI */
  is_hidden: boolean;
  /** Additional JIDs merged into this unified contact profile (e.g. @lid + @s.whatsapp.net) */
  merged_jids: string[];
  /** Last message timestamp analyzed */
  last_analyzed_msg_ts: number;
  /** Number of new meaningful messages since last AI update */
  pending_new_messages: number;
  /** True when new meaningful messages arrived and external AI should refresh this profile */
  needs_ai_refresh: boolean;
  created_at: number;
  updated_at: number;
  last_ai_updated_at: number | null;
  /** Enriched runtime fields for UI display */
  closeness_score?: number;
  last_message_preview?: string | null;
  last_active_time?: number | null;
  last_message_from_me?: boolean | null;
  avg_reply_minutes?: number | null;
  open_commitment?: { title: string; detail: string; due_label: string } | null;
  monthly_activity?: Array<{ label: string; mine: number; theirs: number }>;
}

export interface CompactProfileSummary {
  jid: string;
  display_name: string | null;
  is_group: boolean;
  labels: string[];
  relationship: string | null;
  preferred_languages: string | null;
  communication_style: string | null;
  writing_guidelines: string | null;
  pinned_notes: string | null;
  ongoing_topics: string[];
  needs_ai_refresh: boolean;
}

export interface MessageRow extends ChatMessage {}

export interface ChatRow {
  account_id: string;
  jid: string;
  name: string | null;
  phone_number: string | null;
  last_message_text: string | null;
  last_active_time: number | null;
  unread_count: number;
}

export interface AccountRow {
  id: string;
  label: string;
  auth_dir: string;
  is_primary: number;
  phone_number: string | null;
  user_name: string | null;
  user_jid: string | null;
  created_at: number;
}

export interface ProfileRow {
  account_id: string;
  jid: string;
  display_name: string | null;
  phone_number: string | null;
  is_group: number;
  core_labels: string;
  custom_tags: string;
  pinned_labels: string;
  relationship: string | null;
  bio_and_facts: string | null;
  communication_style: string | null;
  preferred_languages: string | null;
  ongoing_topics: string;
  writing_guidelines: string | null;
  pinned_notes: string | null;
  sample_replies: string;
  group_context: string | null;
  style_metrics: string | null;
  shared_details: string;
  is_hidden: number;
  merged_jids: string;
  last_analyzed_msg_ts: number;
  pending_new_messages: number;
  needs_ai_refresh: number;
  created_at: number;
  updated_at: number;
  last_ai_updated_at: number | null;
}
