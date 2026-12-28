# Conversation recall and memory

Three small additions make past conversations cheaper to re-enter without
loading an entire chat history into the model context.

## Search filters

`search_messages` accepts two new filters:

- `unanswered: true` — incoming messages that have no later outbound reply in
  the same chat. This is useful for finding dropped threads.
- `has_media: true` — messages whose raw message contains a media attachment
  (image, video, audio, document or sticker).

Both can be combined with the existing `chat`, `from_me`, `after` and `before`
filters. `unanswered` implicitly restricts results to incoming messages.

## Message context

`get_message_context({ message_id, before: 5, after: 5 })` returns the target
message plus adjacent messages in the same chat, in chronological order. Pass
the message id from a search result or history call.

## Conversation digest

`get_conversation_digest({ chat, limit: 50 })` returns a compact snapshot:

- chat and compact contact profile
- message counts in the requested window and media count
- first/last message timestamps and last inbound/outbound timestamps
- `awaiting_reply` when the newest message is incoming
- top participants and the last 10 formatted messages
- saved notes for the conversation

`limit` is the recent window used for the snapshot (max 200); it is not a total
message count for the entire chat.

## Durable conversation notes

Use `save_conversation_memory({ chat, note, tags })` to remember a fact,
commitment or open loop. Notes live in SQLite in the `conversation_memories`
table, keyed by account and chat JID. `list_conversation_memories` returns notes
for one chat, or recent notes across the selected account. Their contents are
returned in `get_conversation_digest.memories`.

Notes are explicit: the server does not automatically generate them. There is
no embedding/vector search in this pass; FTS5 keyword search, the new filters,
context lookup and digest cover the retrieval path without an external model
dependency.
