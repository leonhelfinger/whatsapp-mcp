# Outbound safety controls

Sending is the riskiest capability in a WhatsApp MCP server. This first pass
adds persistent opt-outs, an audit trail, and delivery-state reporting to the
outbound path.

## Do-not-contact opt-outs

Use the `set_outbound_opt_out` tool with a contact name, phone number or JID:

```json
{
  "recipient": "+436701234567",
  "opted_out": true,
  "reason": "asked not to be contacted"
}
```

The opt-out is stored in SQLite per account. `send_whatsapp_message` and
`send_media` refuse the send with an explanatory error; `send_reaction` is not
blocked. Set `"opted_out": false` to remove the block. `list_outbound_opt_outs`
shows the current list. An `account_id` of `*` in the table acts as a global
opt-out for all accounts.

## Audit trail

Successful and failed MCP sends write a row to the local `outbound_audit` table:
timestamp, account, tool, result (`sent`, `blocked`, `failed`), recipient JID,
message ID, and a short detail. Read it with `list_outbound_audit`.

Text previews in `detail` can contain message content. Treat that table as
private data. The audit trail is not yet a full MCP call log: only the outbound
send tools (`send_whatsapp_message`, `send_media`, `send_reaction`) write to it.

## Delivery status

Every successful send records `delivery_state: "sent"`. When Baileys reports a
message status update, the server maps it to `delivered` or `read` and stores
the latest state in `message_delivery`. `get_message_delivery_status` looks the
state up by message ID. The `send_whatsapp_message` and `send_media` responses
include the initial delivery state.

Receipts are best-effort and depend on WhatsApp delivering them to the linked
device. `sent` means the socket accepted the message; it does not prove the
recipient received it. For group chats, any participant's receipt records the
highest observed state. The state is persisted in SQLite, so it survives a
restart.

## Not yet included

This branch is the first safety layer. Draft-to-confirm approval, per-client
read/send API scopes, quiet hours and a persisted retry outbox are not included
yet and should land in later changes.
