# Inbox workflow

The inbox workflow is a small amount of per-chat state on top of existing
unread counts. It does not replace the CRM UI; it gives MCP agents the same
kind of triage helpers a person would use.

## `get_inbox`

```json
{ "only_unread": true, "limit": 20 }
```

Returns chats ordered by pinned first, then last activity. Each entry carries
the chat name/JID, last message preview, unread count, `awaiting_reply` (the
latest message in the chat is incoming), workflow fields, and a
`suggested_next_action` of `reply`, `task` or `none`.

By default muted, snoozed (until the timestamp passes) and `done` chats are
hidden. The `include_muted`, `include_snoozed` and `include_done` flags reveal
them; `only_unread: false` shows read chats too.

## `update_chat_workflow`

All fields are optional and only supplied values change:

| Field | Meaning |
| :--- | :--- |
| `pinned` | Keep the chat at the top of the inbox |
| `muted` | Hide it from the default inbox |
| `snoozed_until` | ISO date or Unix ms timestamp; set `null` to clear |
| `task` | Next task/follow-up text; set `null` to clear |
| `status` | `open` or `done` |

Example:

```json
{
  "chat": "Alex",
  "pinned": true,
  "snoozed_until": "2027-01-04T09:00:00Z",
  "task": "Confirm the Tuesday pickup"
}
```

## `mark_chat_read`

Sets `is_read = 1` for all unread incoming messages in the chat and clears the
local unread count. This is **local state only**: it does not send read
receipts to WhatsApp. Use it when an agent has handled the thread and should
not see it again in `get_unread_messages`.

## Storage and limits

Workflow state lives in the `chat_workflow` SQLite table, keyed by account and
chat JID. Snooze expiry is evaluated when `get_inbox` is called; no background
timer is needed. Task text can be used as a simple reminder label, but a
scheduled reminder or daily digest is not part of this pass.
