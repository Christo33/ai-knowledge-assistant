# P05 embeddings and exact cosine search

Use Node.js 24 and the [P02 database setup](P02_SETUP.md). P05 applies an additive migration to the same PostgreSQL 17 and pgvector database. P04 ingestion still requires Poppler and `prlimit` on the API host. The P02 laptop cgroup enforcement check and the P03 live Gemini/Groq checks remain open.

```sh
npm ci
docker compose up -d --wait
npm run db:generate
npm run db:migrate
npm run typecheck
npm run lint
npm run build
npm run test:embeddings -w @aka/api
```

## Configure and register a model

The default configuration has no enabled provider or model. Before choosing a model, confirm its current model ID, task support, output dimensions and authorized pricing in your account. Set `GEMINI_EMBEDDING_API_KEY` privately in the server environment and `GEMINI_EMBEDDING_MODELS` to a JSON array of objects with `name`, `version`, `dimensions` and `taskMode`. For example, the shape is `[{"name":"<verified-model-id>","version":"v1","dimensions":768,"taskMode":"retrieval"}]`. Use 768 only when that model supports it. Choose `retrieval` for models supporting Gemini's `RETRIEVAL_DOCUMENT` and `RETRIEVAL_QUERY` task types. Choose `none` only for a model whose documented embedding format supports the same retrieval space without those task types. Configure a new version when changing dimensions, tasks or upstream model behavior. [Gemini embeddings](https://ai.google.dev/gemini-api/docs/embeddings) · [API reference](https://ai.google.dev/api/embeddings) · [Pricing](https://ai.google.dev/gemini-api/docs/pricing)

Restart the API after changing its embedding configuration. Use `POST /api/embedding-models` with the existing `X-API-Key` header and `{"provider":"gemini","name":"<verified-model-id>","version":"v1"}`. The server registers only versions present in its configuration. Keep provider keys out of `VITE_*` variables. Embedding sends document chunks and queries to the configured provider. A restricted cloud must allow `generativelanguage.googleapis.com`. Node fetch can use a configured HTTP proxy via `NODE_USE_ENV_PROXY=1`.

## Indexing and search

The following routes use the same API key and are relative to `/api/collections/{collectionId}`.

| Method and path | Purpose |
| --- | --- |
| `GET /embedding-index` | Read active, target and previous model IDs, missing chunk counts and job statuses. |
| `POST /embedding-index/reindex` | Queue missing or stale vectors using `{"modelId":"<uuid>"}`. Repeating the request does not duplicate jobs. Failed jobs can be resubmitted explicitly. |
| `POST /embedding-index/activate` | Atomically promote the target once every chunk from successfully processed documents has a current vector for that model. |
| `POST /embedding-index/rollback` | Restore the previous model within 24 hours, once it is complete. Rollback consumes the saved version. |
| `POST /embedding-index/cancel` | Cancel a pending replacement and prune its unused vectors and queued jobs. |
| `POST /embedding-index/cleanup` | Remove obsolete vectors and jobs while retaining active, pending and rollback-eligible models. |
| `PATCH /embedding-index` | Set `{"threshold":0.2}` or another cosine score from -1 through 1. The default is 0. |
| `POST /semantic-search` | Search with `{"query":"search text","topK":5}`. Input limit is 2,000 characters. `topK` defaults to 5 and is capped at 20. |

After initial reindexing reaches zero missing chunks, activate the target. New successful P04 ingestions queue chunks for the active and replacement models and for the previous model during its rollback window. A document becomes searchable only once all its chunks have current vectors for the active model. Stale hashes are rejected by search and completeness checks. Reindex after out-of-band SQL edits to chunks.

One PostgreSQL-backed worker claims a batch across API processes. Batch size defaults to eight, provider timeout to 30 seconds and the indexing lease to 75 seconds. A retryable indexing failure can use one additional attempt per indexing cycle. Restart recovery releases expired leases and stale completions cannot overwrite newer vectors. Deleting a queued or completed document cascades to jobs and vectors. Deleting a document with an in-flight embedding returns 409 until the lease settles.

Search ranks exact pgvector cosine similarity in PostgreSQL and returns ranked chunks with their document, collection, source metadata and score. Scores express cosine similarity and are unsuitable as calibrated probabilities. HNSW and IVFFlat are deferred. Usage fields are included only when reported by the provider. Model and usage logs omit document text, queries and credentials.

## Verification

Set `P05_TEST_DATABASE_URL` to a dedicated migrated PostgreSQL database and run `npm run test:embeddings:db -w @aka/api`. The suite uses a synthetic Gemini transport with real pgvector storage and ranking. Its benchmark makes 20 loopback HTTP requests over 512 synthetic 768-dimensional vectors. These tests do not measure semantic retrieval quality or provider latency. Live verification requires configured credentials and authorized free or low-cost access.

Stop the API and Vite, then run `docker compose stop` to retain the database volume.
