# Semantic memory

`semantic_search` finds messages and saved conversation memories that **sound
like** a natural-language query, even when the exact words differ. It sits
alongside the FTS5 keyword search (`search_messages`) and the conversation
digest (`get_conversation_digest`).

- **Offline by default:** local hashed n-gram embeddings (`hash-ngram-v1`,
  384 dimensions), deterministic, no model download, no network calls.
- **Optional model embeddings:** set `EMBEDDINGS_PROVIDER=openai` to use any
  OpenAI-compatible `/embeddings` endpoint (OpenAI, Ollama `/v1/embeddings`,
  LM Studio, vLLM, ...).
- Vectors are stored in SQLite (`semantic_embeddings`) as Float32 BLOBs keyed by
  `(kind, ref_id, model)`.

What gets indexed:

| Kind | Source | Notes |
| :--- | :--- | :--- |
| `message` | `messages` rows | Non-empty text, excluding the `[Non-text message]` placeholder; text truncated to 2000 chars for embedding; media captions are part of message text |
| `memory` | `conversation_memories` rows saved via `save_conversation_memory` | Saved conversation notes only; auto-generated summaries are not produced here (use `get_conversation_digest`) |

Profiles, tasks, reminders, drafts and outbox items are not embedded.

## Embedding providers

### Local hash embeddings (default)

`EMBEDDINGS_PROVIDER=hash` (the default; also used for any unrecognized value):

- Lowercases/normalizes text, extracts word tokens, word bigrams, and character
  3/4/5-grams; feature-hashes them (signed FNV-1a) into 384 buckets; L2
  normalizes the vector.
- Captures lexical and morphological similarity, shared words/stems and small
  typos (character n-grams). It is **not** a neural semantic model: synonyms
  with no shared characters (e.g. "car" vs "automobile") generally do not score
  high.
- Deterministic across runs and machines; model id `hash-ngram-v1`.
- Empty/whitespace text yields a zero vector and is not indexed.

### OpenAI-compatible embeddings

```bash
EMBEDDINGS_PROVIDER=openai
EMBEDDINGS_MODEL=text-embedding-3-small
EMBEDDINGS_BASE_URL=https://api.openai.com/v1
EMBEDDINGS_API_KEY=sk-...
EMBEDDINGS_TIMEOUT_MS=15000
```

- Requests `POST {BASE_URL}/embeddings` with `{model, input: [...]}` in batches
  of 32; expects the standard `{data: [{index, embedding: [...]}]}` response.
- `EMBEDDINGS_BASE_URL` defaults to `https://api.openai.com/v1`;
  `EMBEDDINGS_MODEL` defaults to `text-embedding-3-small`; the API key is
  optional (for local endpoints); timeout 1–120 s (default 15 s).
- Stored model id: `openai:<EMBEDDINGS_MODEL>`.
- Dimension comes from the provider; different models are never compared.
- Request failures throw the HTTP status/body (up to 300 chars). During
  `semantic_search` auto-indexing, a failed index pass is logged and the search
  continues against the existing index; the query embedding itself must succeed.
- **Privacy:** with a remote provider, message text and memory notes are sent
  to that endpoint for embedding. Use the default `hash` provider if data must
  stay on the server.

Changing provider/model does not delete old vectors; they remain under their old
model id and are ignored. Run `index_semantic_memory` (optionally `force: true`)
after switching to build vectors for the new model.

## Indexing

Storage (`semantic_embeddings`): `kind`, `ref_id`, `account_id`, `chat_jid`,
`model`, `dim`, `vector` (Float32 BLOB), `text_hash` (SHA-1 of the prepared
text), timestamps. Primary key `(kind, ref_id, model)`.

`index_semantic_memory` (MCP, `draft` scope) / `POST /api/semantic/index`
(admin/browser):

```json
{ "limit": 1000, "force": false, "chat": "Maya", "account": "default" }
```

- Processes up to `limit` (1–5000, default 1000) most recent messages and most
  recent memories for the filter.
- Skips items whose text hash is unchanged for the active model; `force: true`
  re-embeds them.
- Upserts vectors and returns:
  `messages_indexed`, `memories_indexed`, `skipped`, `considered`,
  `remaining_messages`, `remaining_memories`, plus `stats`.
- Re-run until `remaining_*` are zero to backfill all history. There is no
  background embedding worker; indexing happens when you call the tool or
  through search auto-indexing.

**Auto-indexing:** `semantic_search` indexes up to 200 recent unindexed items
for its account/chat filter before searching (default; pass
`auto_index: false` to skip). The result's `auto_index` field reports what was
indexed and what remains. For a large backlog, call `index_semantic_memory`
explicitly.

`semanticMemoryStats(accountId?)` (`GET /api/semantic/status`) reports provider,
model, dimensions, indexed/eligible messages and memories, and remaining work.

## Search

`semantic_search` (MCP, `read` scope) / `GET /api/semantic/search`:

```json
{
  "query": "complaint about a late delivery",
  "limit": 10,
  "kinds": ["message", "memory"],
  "chat": "Maya",
  "min_score": 0.08,
  "auto_index": true,
  "account": "default"
}
```

- `query` is required (max 2000 chars). The query is embedded with the active
  provider; cosine similarity is computed against every indexed candidate for
  the active model matching the account/chat/kind filters.
- `limit` 1–50 (default 10); `min_score` −1..1 (default **0.08**; raise for
  precision, lower to see weaker matches); `kinds` defaults to both.
- Results are sorted by descending score (ties by recency) and rounded to 4
  decimals:
  - message: `kind`, `score`, `account_id`, `chat_jid`, `message_id`, `text`,
    `sender_name`, `from_me`, `timestamp`;
  - memory: `kind`, `score`, `account_id`, `chat_jid`, `memory_id`, `text`,
    `tags`, `created_at`, `updated_at`.
- Response includes `model`, `min_score`, `candidates`, `count`, `results`,
  `auto_index` and a `note` when no results are returned (empty index vs
  `min_score` too high).
- Default `hash` similarities are lower than model-based ones; 0.08 is tuned for
  the hash provider. For OpenAI-compatible models, try ~0.25–0.45.
- No hybrid re-ranking, metadata boosting or cross-encoder; for exact keywords
  use `search_messages` (FTS5).

REST equivalents:

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/semantic/search?q=&limit=&kind=message|memory|all&chat=&account_id=&min_score=&auto_index=false` | `read` | Search |
| `GET /api/semantic/status?account_id=` | `read` | Provider/index stats |
| `POST /api/semantic/index` with `{limit?, force?, chat?, account_id?}` | `admin` / browser | Backfill/refresh |

## Conversation summaries and digests

Semantic indexing covers **saved conversation memories**, not auto-generated
summaries. Existing tools remain the way to get structured summaries:

- `get_conversation_digest` — per-chat digest of recent messages and saved
  memories;
- `get_inbox` — unread/awaiting-reply state, due reminders, open tasks;
- `get_unread_messages` / `get_recent_messages_feed` — raw feeds.

An agent can call `get_conversation_digest`, then `save_conversation_memory` for
a durable note; that note becomes semantically searchable after indexing.

## Performance and limitations

- Similarity search is brute-force cosine over candidate rows (fine for tens of
  thousands of messages; no ANN/vector index). Narrowing by `chat`/`account`
  reduces candidates; `kinds` limits to messages or memories.
- Embedding storage is 384 × 4 bytes (plus overhead) per hash vector; remote
  models may be larger.
- `remaining_*` counts never-indexed items; changed text is handled by the
  text-hash skip/force logic. Deleting a message does not delete its embedding
  row; search skips rows whose source message/memory no longer exists.
- Multi-account data is indexed per account; profiles are global and not part of
  this index.
- With a remote provider, indexing can be slow/costly for large histories; use
  filters and bounded limits.
- No automatic re-embedding when the provider/model changes; reindex explicitly.

## Verification

```bash
node --import tsx --test tests/semantic-memory.test.ts
```

Coverage: deterministic normalized hash embeddings, related/typo/unrelated
ranking, OpenAI-compatible endpoint request/auth/batching/error handling,
indexing counts/hash-skip/remaining/stats, search ranking and thresholds,
message/memory kind filters, chat/account filters, auto-indexing new messages,
forced reindexing, MCP tools, REST search/status/index endpoints and scope
classification.
