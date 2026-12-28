# Draft-and-confirm outbound sending

Outbound messages can be split into two steps: an agent **drafts** a message,
a human **approves** it, and only then is it sent. Direct sends remain
available; confirmation can be enforced per deployment.

## Two ways to use it

1. **Always available, opt-in per send.** Call `create_outbound_draft` (or the
   CRM's Outbound Approvals review of an agent-created draft), then
   `send_outbound_draft` with `confirm: true`.
2. **Enforced deployment-wide.** Set:

   ```bash
   OUTBOUND_CONFIRMATION=required
   ```

   With this mode, `send_whatsapp_message` and `send_media` do **not send**.
   They create a pending draft and return:

   ```json
   {
     "status": "confirmation_required",
     "sent": false,
     "draft": {
       "draft_id": "draft_ab12cd34ef56ab78",
       "status": "pending",
       "recipient_jid": "15550001111@s.whatsapp.net",
       "text": "Hi Maya, are we still on for tomorrow?",
       "created_by": "assistant"
     },
     "next_step": "Show this draft to the user; ... call send_outbound_draft with confirm: true ..."
   }
   ```

   `send_reaction` has no draft equivalent; in required mode it returns
   `confirmation_required` unless called with `confirm: true`.

`OUTBOUND_CONFIRMATION=off` is the default and preserves the previous direct
send behavior.

## MCP tools

| Tool | Scope | Behavior |
| :--- | :--- | :--- |
| `create_outbound_draft` | `draft` | Create a text or media draft without sending. Resolves the recipient JID. Returns the draft and instructions. |
| `get_outbound_draft` | `read` | Read one draft and its status/edit state. |
| `list_outbound_drafts` | `read` | List drafts, `pending` by default; `status: "all"` for history. |
| `update_outbound_draft` | `draft` | Edit text/caption/recipient of a pending draft. Keeps the original text. |
| `cancel_outbound_draft` | `draft` | Cancel a pending draft. |
| `send_outbound_draft` | `send` | Preview when `confirm` is not `true`; with `confirm: true` sends the draft (optionally with edited `text`/`caption`). |

`get_writing_brief` now also returns `recent_human_edits`: up to five
`{original_draft, sent_version, edited_at}` pairs for that chat, so an agent
can see how the human tends to rewrite its drafts. A note explains that these
are direction signals, not content to copy.

### Typical agent flow

1. Call `get_writing_brief` for the contact.
2. Call `create_outbound_draft` (or `send_whatsapp_message` in required mode,
   which returns a draft).
3. Show the draft text to the user and wait for their approval.
4. If the user wants changes, either pass the edited text to
   `send_outbound_draft` (`text` or `caption`) or call `update_outbound_draft`
   and confirm again.
5. Call `send_outbound_draft` with `confirm: true`.
6. If the send fails, the draft becomes `failed` with an `error`; once the
   connection is back, approve/retry it. If the draft is `expired`,
   `cancelled`, `rejected` or `sent`, a new draft is required.

Draft content is never sent automatically by the server.

## Draft lifecycle

```text
pending ──approve──▶ approved ──send──▶ sent
   │                    │
   ├──send(confirm)─────┘
   ├──reject──▶ rejected
   ├──cancel──▶ cancelled
   ├──expire──▶ expired
   └──send error──▶ failed (editable / retryable)
```

- Default lifetime is 24 hours (`OUTBOUND_DRAFT_TTL_MS`, minimum 60 seconds).
  Expired drafts return `status: "expired"` and cannot be sent.
- `pending`, `approved` and `failed` drafts are editable. Edit attempts on
  other states are refused.
- Sending an already-sent draft is refused; the sent message id is returned.

## Human approval in the CRM

The `/profiles` rail has an **Outbound approvals** button with a pending
badge. The view lists drafts (filters: Pending, Approved, Sent, Failed, All)
and shows recipient, account, creating key, time, media details and errors.

For editable drafts a human can:

- edit the draft in place and click **Save edit**;
- click **Approve & send** (saves any unsaved edit first, then approves and
  sends);
- click **Reject**.

Draft changes are pushed live over the existing SSE stream
(`draft_updated`), so badges and the view refresh when an agent creates a
draft. Browser sessions are required for approvals/mutations; the API is:

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/outbound/drafts?status=pending&account_id=&limit=` | `read` | List drafts + `pending_count` |
| `GET /api/outbound/drafts/:id` | `read` | One draft |
| `PATCH /api/outbound/drafts/:id` with `{text}` or `{caption}` / `{recipient}` | `admin` / browser | Save an edit |
| `POST /api/outbound/drafts/:id/approve` with `{send: false}` or `{send: true}` | `admin` / browser | Approve, optionally send immediately |
| `POST /api/outbound/drafts/:id/send` | `admin` / browser | Send an already-approved draft |
| `POST /api/outbound/drafts/:id/reject` with `{reason?}` | `admin` / browser | Reject |
| `POST /api/outbound/drafts/:id/cancel` | `admin` / browser | Cancel |

A failed approve/send returns the error plus the updated draft
(`status: "failed"`, `error`); the send error is kept on the draft for the next
review.

## Edit signals

Edits are recorded only when an edited draft is **successfully sent**:

- `original_text` is the first text/caption the draft was created with.
- `final_text` is the text/caption at send time.
- A row is added to `draft_edits` and surfaced in `get_writing_brief` as
  `recent_human_edits`.
- Reverting an edit before sending records no signal.
- Sending unchanged records no signal.

Only text/caption edits are captured; media bytes are never analysed or
modified.

## Audit trail

Outbound audit entries (`outbound_audit` / `list_outbound_audit`) record:

- status `drafted` when a direct send was converted into a draft;
- `sent`, `blocked` (for example opt-out) or `failed` for draft sends;
- the tool name (`send_outbound_draft`, `crm_approve_outbound_draft`, ...);
- `auth_label` of the key or `crm-session` that performed the action.

Drafts also track `created_by`, `approved_by`, `approved_at` and
`sent_message_id`.

## Notes and limitations

- MCP `confirm: true` is an explicit second step, but it is still asserted by
  the agent. If you need human-only approval, use `OUTBOUND_CONFIRMATION=required`
  and have agents create drafts that a human approves in the CRM (the MCP
  `send_outbound_draft` tool can send any pending draft, so scope `send` keys
  accordingly).
- With `OUTBOUND_CONFIRMATION=off`, a `send`-scoped key can still send directly;
  use drafts/approval mode if that should be impossible.
- Drafts are stored in the local SQLite database like other outbound data.
  Keep `STORAGE_DIR` private.
- Approval does not bypass opt-outs or WhatsApp connection checks; the send
  path enforces them.
- If quiet hours are active, approving/sending a draft does not send
  immediately: the draft is approved, queued in the outbox and delivered after
  quiet hours (see [`SCHEDULING.md`](SCHEDULING.md)). Admin keys can pass
  `force_now: true` to `send_outbound_draft` to bypass quiet hours.

## Verification

```bash
node --import tsx --test tests/outbound-drafts.test.ts tests/api-scopes.test.ts
```

These tests cover draft creation/validation, expiry, edit tracking, approval
transitions, the shared send path (preview, success, failure/retry, media),
enforced confirmation mode over MCP, human edits in `get_writing_brief`, and
the CRM API with read/admin scopes.
