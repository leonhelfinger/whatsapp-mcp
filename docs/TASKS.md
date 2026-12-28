# Thread-level tasks

Older versions tracked one free-text `task` on `chat_workflow` per chat. Thread
tasks add a proper `chat_tasks` table with **multiple tasks per conversation**,
optional due dates, assignee labels and open/done/cancelled lifecycle, so an
agent can manage real follow-ups without overwriting a single note.

The legacy `chat_workflow.task` field still works (`update_chat_workflow`); it
is independent of thread tasks.

## Data model

`chat_tasks`:

| Field | Meaning |
| :--- | :--- |
| `id` | `task_<hex>` |
| `account_id` | WhatsApp account |
| `chat_jid`, `chat_name` | Conversation the task belongs to (`chat_name` keeps the user-facing name used at creation) |
| `title`, `notes` | Task text and optional details |
| `due_at` | Optional epoch ms |
| `assigned_to` | Optional label (person or agent name); not tied to auth identities |
| `status` | `open`, `done` or `cancelled` |
| `created_by` | Auth label of the key that created it |
| `created_at`, `updated_at`, `completed_at` | Timestamps |

Indexes cover `(account_id, chat_jid, status, due_at)` and `(status, due_at)`.

## MCP tools

| Tool | Scope | Notes |
| :--- | :--- | :--- |
| `create_task` | `draft` | `chat` (name/phone/group/JID), `title`, optional `notes`, `due_at` (ISO or Unix s/ms) or `in_minutes`, optional `assigned_to`, `account` |
| `list_tasks` | `read` | Optional `chat`, `status` (`active` default, `open`, `overdue`, `completed`, `done`, `cancelled`, `all`), `limit`, `account`; returns counts |
| `update_task` | `draft` | `task_id` + any of `title`, `notes`, `due_at` (null clears), `in_minutes`, `assigned_to`, `status` |
| `complete_task` | `draft` | Marks an open task done |
| `delete_task` | `draft` | Hard delete |

Behaviour:

- `chat` is resolved with the same contact/group/JID logic as other tools; an
  unresolvable chat returns a clear error.
- `active` means `status = 'open'`; `overdue` means open with `due_at < now`;
  `completed` equals `done`.
- Sorting: open first, then due date ascending with no-due tasks last, then most
  recently updated.
- `complete_task` on an already-done task is a no-op; completing a cancelled
  task is refused. Reopening a done task via `update_task` clears
  `completed_at`. Cancelling a done task is allowed (status becomes
  `cancelled`).
- `list_tasks` and `get_inbox` compute `overdue` against the current clock.
- Deleting is permanent; there is no archive. Use `cancelled` for history.

## Inbox integration

`get_inbox` now includes:

- `open_tasks_count` — total open tasks for the account filter;
- `overdue_tasks_count` — open tasks past due;
- `open_tasks` — up to 20 open tasks (earliest due first), each with the full
  task summary including `overdue`.

This sits next to `due_reminders_count` / `due_reminders`. The legacy
per-chat `workflow.task` field remains in each inbox item.

## REST API

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/tasks?status=active&chat=&account_id=&limit=` | `read` | Tasks + counts (`open`, `done`, `cancelled`, `open_total`, `overdue`) |
| `POST /api/tasks` with `{chat, title, notes?, due_at? | in_minutes?, assigned_to?, account_id?}` | `admin` / browser | Create (201) |
| `PATCH /api/tasks/:id` with any updatable field | `admin` / browser | Update |
| `POST /api/tasks/:id/complete` | `admin` / browser | Mark done |
| `DELETE /api/tasks/:id` | `admin` / browser | Delete |

Mutating routes are subject to the same scoped-key model as the rest of
`/api` (browser session or admin key). The CRM UI does not have a dedicated
task panel yet; the API and MCP tools are the current interfaces.

## Events

Task changes emit application events (available to push subscriptions and
webhooks):

| Event | When | `data` |
| :--- | :--- | :--- |
| `task.created` | A task is created | `task_id`, `title`, `due_at`, `assigned_to`, `status` |
| `task.updated` | Title/notes/due/assignee/status changed (not a transition to done) | `task_id`, `title`, `status`, `due_at`, `assigned_to`, `previous_status` |
| `task.completed` | Status transitions to `done` | `task_id`, `title`, `status`, `due_at`, `assigned_to`, `previous_status` |
| `task.deleted` | A task is deleted | `task_id`, `title`, `status` |

Every task event carries `account_id` and `chat_jid` on the envelope. See
[`EVENTS.md`](EVENTS.md).

## Limitations

- Assignees are free-text labels; there is no user directory, assignment
  notification or permission based on `assigned_to`.
- Due dates are arbitrary timestamps; no recurring tasks or calendar sync.
- No task UI in `/profiles` yet (API/MCP only).
- Tasks are local data: included in SQLite backups, not sent to WhatsApp.

## Verification

```bash
node --import tsx --test tests/tasks-analytics.test.ts
```

Coverage: creation/validation, due/assignee labels, overdue and status
filters, counts, update/reopen/complete/cancel/delete transitions, MCP tools,
`get_inbox` integration, REST routes and tool-scope classification.
