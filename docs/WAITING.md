# Waiting for new messages

Agents often need to wait for a reply without polling the whole history every
few seconds. `wait_for_messages` is an MCP long-poll built on the same live
message event stream that powers the CRM UI.

## Parameters

| Parameter | Default | Purpose |
| :--- | :--- | :--- |
| `timeout_seconds` | `25` | How long to hold the call open (1–55 seconds). |
| `cursor` | new | Opaque cursor returned by the previous `wait_for_messages` call. |
| `chat` | all | Restrict to a contact name, group title, phone number or chat JID. |
| `include_from_me` | `false` | Match incoming messages only by default; set `true` to include your own. |
| `limit` | `20` | Maximum messages to return. |
| `account` | primary | Account id, label, or phone number (or `all`). |

## Cursor behaviour

The cursor is a compact `(timestamp, message id)` token. When you pass it in,
the tool first reads any messages that arrived after it from SQLite. If none
are waiting, it listens to the live event bus until a matching message arrives
or the timeout expires. This closes the gap between two long-poll calls.

The response has this shape:

```json
{
  "timed_out": false,
  "waited_ms": 1843,
  "cursor": "eyJ0IjoxNzk4NDQzMDAwMDAwLCJpIjoiQUJDRCJ9",
  "count": 1,
  "messages": [
    {
      "id": "ABCDEF123456",
      "account_id": "default",
      "chat_jid": "15551234567@s.whatsapp.net",
      "text": "Are we still on for tomorrow?",
      "from_me": false
    }
  ]
}
```

Every returned message includes `account_id`, including when `account` is
`all`. This tells the client which number received it and lets the client
filter out accounts it does not want (for example a private account).

Always reuse `cursor` on the next call. A call without a cursor starts a fresh
stream at the current time and will not return older messages.

## Example workflow

1. Call `get_unread_messages` or `get_chat_history` to read the backlog.
2. Call `wait_for_messages({ timeout_seconds: 30 })` and wait for the next
   incoming message.
3. Process the returned messages, then call `wait_for_messages` again with
   the returned `cursor`.
4. If `timed_out: true`, call again with the same cursor.

The optional `chat` filter uses the same resolution as the other messaging
tools, so an exact name, phone number or JID all work. If a chat cannot be
resolved the call returns an MCP error rather than waiting forever.
