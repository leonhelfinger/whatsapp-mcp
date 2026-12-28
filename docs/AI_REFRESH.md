# AI Refresh

`AI Refresh` is a **status badge**, not a button and not a built-in AI job. It
is shown when a profile has `needs_ai_refresh = true`.

## How the flag works

1. A meaningful message arrives for a chat. The server starts a five-minute
   debounce (so a burst of messages is processed once).
2. When the timer fires, the server rebuilds the deterministic baseline
   (statistics, sample replies), adds the pending message count, and sets
   `needs_ai_refresh = true`.
3. The MCP message tools include an `ai_action_hint` telling the connected AI
   client to call `update_contact_profile` with its new facts, topics, style
   notes and guidelines.
4. `update_contact_profile` sets `is_ai_update: true`, which clears
   `needs_ai_refresh` and `pending_new_messages` and sets
   `last_ai_updated_at`. The badge disappears.

The server has no LLM built in: if the MCP client ignores the hint, the badge
correctly stays as "waiting for AI". The sidebar badge now reads **Needs AI
refresh** and has a tooltip explaining this. Clicking the contact row opens
the profile; the badge itself is not an action.

## After a reply

After a successful MCP reply — `send_whatsapp_message` or `send_media` — the
server now treats that chat as handled by the AI:

- the chat's pending debounce timer is cancelled;
- the deterministic baseline is rebuilt from the conversation;
- `pending_new_messages` becomes `0`, `needs_ai_refresh` becomes `false`, and
  `last_ai_updated_at` is set;
- the send response includes `profile_refreshed: true` when a profile was
  refreshed.

This only clears the pending flag and refreshes computed style metrics. It
does not invent semantic profile facts; for relationship, bio, writing
guidelines or shared-detail changes, the AI should still call
`update_contact_profile` with what it learned. A new inbound message after
the reply starts a fresh debounce and will flag the chat again normally.

## Stale timer fix

Previously a successful `update_contact_profile` could be undone by a timer:

- a message arrived and scheduled the 5-minute auto-update;
- the AI client updated the profile before the timer fired (clearing the flag);
- the old timer then fired and set `needs_ai_refresh = true` again.

The notifier now records the newest pending message timestamp. When the timer
fires it compares that with `last_ai_updated_at`; if the AI update is newer,
the timer skips re-flagging the profile. A message that actually arrived after
the last AI update still sets the flag normally.

## Checking the queue

Use `list_contact_profiles({ "needs_ai_refresh": true })` from MCP. On the
server database:

```sql
SELECT account_id, display_name, pending_new_messages, last_ai_updated_at
FROM contact_profiles
WHERE needs_ai_refresh = 1
ORDER BY updated_at DESC;
```

`pending_new_messages` is the number of messages accumulated since the last
AI update; `last_ai_updated_at` is the timestamp of the last successful
`update_contact_profile` call.
