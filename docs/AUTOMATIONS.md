# Automation rules

Automation rules react to **live message events** and perform safe, local
actions on the workspace: set a chat workflow task, pin/mute/snooze a chat, add
a profile tag, or create a reminder. Rules **never send WhatsApp messages** and
never run against historical messages.

All automation management tools require the **admin** scope. Rules are stored
in SQLite (`automation_rules`, `automation_runs`) and are evaluated by an
in-process engine started with the server (`initAutomationEngine()`).

## Triggers and conditions

| Trigger | Event |
| :--- | :--- |
| `message_received` (default) | Live inbound message stored (`message.received`) |
| `message_sent` | Live outbound message stored (`message.sent`) |

A rule matches when **all** its conditions hold (conditions are AND-ed; an
empty `conditions` object matches every event of the trigger type for the
rule's account):

| Condition | Type | Semantics |
| :--- | :--- | :--- |
| `text_contains` | string or string[] (1–20, each ≤200 chars) | **All** listed substrings appear in the message text, case-insensitive |
| `text_matches` | regex string (≤200 chars) | Inline regex matched case-insensitively; validated at rule save; an invalid regex fails validation |
| `chat_jid` | string | Exact chat JID |
| `chat_contains` | string | Substring of the chat JID |
| `sender_jid` | string | Exact sender JID |
| `sender_contains` | string | Substring of the sender JID |
| `is_group` | boolean | Chat is a group (`@g.us`) |
| `has_media` | boolean | Message carries image/video/audio/document/sticker media |

Rule-level `account_id` is `null` (all accounts) or a specific account. An
event from another account is ignored. Unknown condition keys are rejected.

Message events include `data.is_group` and `data.has_media` (enriched in
`emitLiveMessageEvent`); templates and conditions also see `data.text`,
`data.sender_name`, `data.sender_jid` and `data.message_id`.

## Actions

A rule may have **1–10 actions**; each runs in order and is recorded
independently. Unknown actions and invalid parameters are rejected when the
rule is created or updated.

| Action | Parameters | Effect |
| :--- | :--- | :--- |
| `set_workflow_task` | `text` (required, ≤1000), `status` (`open` default, or `done`) | Sets `chat_workflow.task` and status for the event's chat |
| `pin_chat` | — | `chat_workflow.pinned = true` |
| `mute_chat` | — | `chat_workflow.muted = true` |
| `snooze_chat` | `minutes` and/or `hours` (positive; default 24h; max 30 days) | Sets `chat_workflow.snoozed_until = now + duration` |
| `add_profile_tag` | `tag` (1–60 chars) | Adds the tag to `contact_profiles.custom_tags` if a profile exists for the chat; otherwise the action is **skipped** |
| `create_reminder` | `message` (≤500), `in_minutes` and/or `in_hours` (default 24h; max 366 days), `if_no_reply` (default `true`) | Creates a reminder (condition `no_reply` when true, otherwise `time`) with `created_by = automation:<rule_id>` |

Placeholders in `set_workflow_task.text` and `create_reminder.message`:
`{text}` (truncated to 300 chars), `{sender_name}` (100),
`{sender_jid}` (120), `{chat_jid}` (120), `{account_id}`, `{message_id}`.

Action results are `applied`, `skipped` (for example no chat JID or no profile)
or `failed` (an exception, e.g. validation error); a failing action does not
stop later actions. Locally applied actions (workflow, tag, reminder) take
effect immediately; the reminder then follows the normal reminder lifecycle.

## Processing and deduplication

1. A message is saved by the WhatsApp manager → `emitLiveMessageEvent` →
   event bridge emits `message.received` / `message.sent`.
2. `initAutomationEngine()` listens for those events and calls
   `processAutomationEvent(event)`.
3. Enabled rules are checked in creation order (newest first within the
   200-rule limit): trigger type, account scope, then conditions.
4. Before applying actions, the engine checks `automation_runs` for the same
   `(rule_id, event_key)` where `event_key = "<event.type>:<message_id>"`.
   A duplicate event is skipped (`already_processed`), so retries/restarts do
   not apply actions twice.
5. Actions run; a run row records the results; the rule's `trigger_count`
   increments and `last_triggered_at` updates.
6. An `automation.triggered` application event is emitted with:

   ```json
   {
     "rule_id": "rule_…",
     "rule_name": "Invoice triage",
     "event_id": "evt_…",
     "trigger": "message.received",
     "event_key": "message.received:ABCDEF123",
     "actions": [{ "type": "pin_chat", "status": "applied" }]
   }
   ```

   Webhooks and push subscriptions can subscribe to `automation.triggered`.
   The engine only listens for `message.received`/`message.sent`, so this
   event cannot re-trigger rules.

Events are only emitted for live traffic. Bulk history sync/backfill does not
trigger rules. If two rules match the same message, both run.

## MCP tools (admin scope)

| Tool | Purpose |
| :--- | :--- |
| `create_automation_rule` | Create a rule: `name`, optional `description`, optional `account` (default primary; `"all"` for every account), `trigger_type`, `conditions`, `actions`, `enabled` |
| `list_automation_rules` | List rules (`enabled` filter, limit) with trigger count and last run |
| `update_automation_rule` | Edit name/description/enabled/account/trigger/conditions/actions |
| `delete_automation_rule` | Delete a rule (run history is kept) |
| `test_automation_rule` | Dry-run a rule against a sample message: returns `matched`, `would_apply` and the sample event. Nothing is written or emitted |
| `list_automation_runs` | Audit recent runs (`rule_id` filter, limit) with applied action results |

Example rule (`create_automation_rule` arguments):

```json
{
  "name": "Invoice triage",
  "trigger_type": "message_received",
  "conditions": { "text_contains": ["invoice"], "is_group": false },
  "actions": [
    { "type": "set_workflow_task", "text": "Handle invoice from {sender_name}: {text}" },
    { "type": "pin_chat" },
    { "type": "add_profile_tag", "tag": "Invoice" },
    { "type": "create_reminder", "message": "Follow up on invoice with {sender_name}", "in_hours": 24 }
  ]
}
```

Dry-run first:

```json
{ "tool": "test_automation_rule", "arguments": {
  "rule_id": "rule_…", "text": "Please find the invoice attached", "sender_name": "Maya"
}}
```

Typical inbound automation flow: `message.received` → workflow task + tag +
reminder → `automation.triggered` event → webhook/push consumers.

## Outbound-safety boundary

- There is **no** send/auto-reply action. An automation cannot call
  `send_whatsapp_message`, send media, approve drafts or schedule outbox items.
- Rules only mutate local workflow state, profile tags and reminders, and emit
  events. Any outbound response still goes through the normal agent/draft/
  confirmation/quiet-hours/outbox path.
- `automation.triggered` events include message text and sender metadata; treat
  webhook endpoints as sensitive.
- Admin scope can change rules and therefore workflow state/tags/reminders for
  future messages. Grant it only to trusted operators.

## Limitations

- No historical replay or backfill; only live message events trigger rules.
- No rule priority ordering or stop-after-first-match; every matching rule runs.
- Regex conditions are operator-supplied and run on short message text; keep
  them simple (max 200 chars, case-insensitive `i`).
- `add_profile_tag` requires an existing profile row for the chat; otherwise
  it is skipped (no profile creation).
- `snooze_chat` is a fixed duration from trigger time; no business hours or
  relative-to-due semantics.
- No management REST routes or CRM UI yet; admin MCP tools are the interface.
- Rules and run history live in SQLite (include them in backups).

## Verification

```bash
node --import tsx --test tests/automations.test.ts
```

Coverage: name/trigger/condition/action validation; CRUD; live inbound message
trigger through the event bridge; workflow task/pin/mute/snooze, profile tag,
reminder creation; template rendering; dedupe by message id; non-matching
text/group/outbound/account cases; disabled rules; `has_media`; skipped
actions; non-`no_reply` reminder; dry-run with no writes/events; MCP create/
list/test/update/trigger/runs/delete and invalid action rejection.
