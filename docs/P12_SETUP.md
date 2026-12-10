# P12 conversation memory and checkpoint recovery

The optional memory API adds private conversation history and restart recovery for explicit local read-only workflows. It compiles the existing LangGraph once with the official PostgreSQL saver alongside the existing stateless graph. Stateless workflows keep their P11 behavior. Persistent workflows accept keyword retrieval, approved local document and ticket reads, arithmetic, and bounded combined local plans. Persistent automatic routing, external calls, remote MCP operations and generated answers are deferred. The stateless MCP calculator remains available under the prior approval rules.

## Installation and schema ownership

Use Node.js 24 and the existing PostgreSQL instance. Set `DATABASE_URL` and `COLLECTIONS_API_KEY`, run `npm ci`, `npm run db:generate`, `npm run db:migrate` and build the API. Enable `MEMORY_ENABLED=true` and start Nest. The official `@langchain/langgraph-checkpoint-postgres@1.2.0` supports Node 18+ and declares LangChain Core `^1.1.44` and checkpoint core `^1.2.0` peers. This phase verifies it alongside pinned LangGraph `1.7.8` and Core `1.5.4` on Node 24. The checkpointer uses a separate two-connection pool.

Prisma owns the application memory tables in `public`. The SDK owns tables and migration versions in `workflow_checkpoints`. On activation the application serializes the supported SDK `setup()` operation under a PostgreSQL advisory lock. The configured database role needs permission to initialize this namespace. The namespace and data remain when memory is disabled. To revert the application, disable memory and keep the additive migration and SDK namespace in place. Restore or downgrade SDK data only with a compatible version and an appropriate database restoration plan.

## API and ownership

Use the existing API key on all requests. Create a session with `POST /api/memory/sessions` and `{"collectionId":"<uuid>"}`. The one-time returned bearer token expires after 24 hours. Send it as `X-Memory-Session` on the following requests.

| Method and path under `/api/memory` | Purpose |
| --- | --- |
| `DELETE /sessions/current` | Revoke the credential. |
| `POST /conversations` | Create a conversation. |
| `GET /conversations?offset=0` | List up to 20 owned conversations. |
| `GET /conversations/:id/messages?before=<seq>` | Read up to 20 newest-first messages using the returned cursor. |
| `POST /conversations/:id/executions` | Supply an `idempotencyKey` UUID and a `workflow` object. |
| `GET /conversations/:id/executions/:execution` | Read execution status and non-sensitive counter totals. |
| `POST /conversations/:id/executions/:execution/resume` | Continue an interrupted execution with current session authorization. |
| `DELETE /conversations/:id` | Idempotently remove conversation records and its SDK checkpoints. |

The workflow object uses P11 fields with collection scope supplied by the session. For example `{"idempotencyKey":"<uuid>","workflow":{"question":"Find setup steps","workflow":"knowledge"}}`. Reusing a key with the same request returns the previous receipt. Reusing it with different content returns a conflict. The API never accepts an SDK thread ID. It generates one thread per execution and binds it to the conversation, session and collection through database relationships. Only hashes of generated tokens and the current collection API key are stored. Rotation of the API key invalidates existing memory-session credentials.

A collection API key still grants collection-wide access to the existing collection API. Session isolation protects the conversation records and does not establish an individual identity. P14 must add an authenticated user owner and migrate memory through a separately authorized claim or controlled reset. A shared key, client-supplied identity or existing conversation ID alone cannot prove account ownership. Rotation and revocation require reauthentication. Expired or revoked sessions remain inaccessible until their retained data is removed. Do not expose this API or MCP publicly.

## Bounds, recovery and deletion

A session may own 20 conversations. A conversation may contain 200 messages, including one reserved result row for each submitted workflow. PostgreSQL limits stored messages to 8 KiB. Large results store a bounded receipt with explicit counts. The separate result role records genuine retrieval or execution outcomes and does not imply a generated assistant answer. Each history request assembles up to 10 recent user messages within 2,000 UTF-8 bytes including per-message overhead. This conservative bound is not an exact token count. History is returned as data and is not embedded, summarized, added to knowledge documents or forwarded to any provider.

The database caps aggregate creation at 128 retained sessions and 128 retained executions. Each execution permits 50 checkpoint reservations, 128 KiB of logical serialized JSON per SDK write, and 512 KiB cumulative logical checkpoint writes. These limits do not measure PostgreSQL row, index, backup or WAL overhead. Committed reservations count even when a process dies before the SDK write completes. Recovery keeps cumulative node and tool counters and the original 60-second wall-clock deadline. Persistent workflows never reserve LLM or research calls. The shared two-workflow process limit and existing downstream limits still apply.

An advisory conversation lock and database uniqueness constraint exclude concurrent active runs. A fenced execution lease guards counter updates, checkpoint reservations and finalization. A process restart releases its advisory lock. An authorized caller can request one recovery before the deadline. There is no unattended replay. The SDK resumes from its latest checkpoint using null input, and an already-completed checkpoint can be finalized without another tool operation. If an interrupted local read produced no durable receipt, it may execute again and consumes another budget reservation. No exactly-once guarantee is made. Persistent SDK checkpoints cannot cross graph versions. Resume rechecks scoped evidence before delivering it. Disconnect cancellation and shutdown release the graph via abort signals.

Conversation retention is 30 days and checkpoint retention is seven days. The default sweep interval is 60 minutes and is configurable via `MEMORY_CLEANUP_MINUTES`. Cleanup uses bounded batches and conversation locks. Resumable executions are protected until their deadline. A durable deletion marker hides memory before SDK `deleteThread` runs; interrupted deletions can retry or be cleaned up automatically. No API exposes SDK history after deletion. Backups and WAL need separate retention and erasure procedures.

## Verification and backlog

With a dedicated migrated fixture database, run `P12_TEST_DATABASE_URL=... npm run test:memory:db -w @aka/api`. The test starts real API processes, uploads a fixture document in the disposable database, forces process death with an active keyword read, and resumes through a checkpoint against the same PostgreSQL database. It confirms persisted results, cumulative counters, isolation, expiration and revocation, retention, quota enforcement, bounded state, and deletion after another interrupted process. P11 regression tests cover the existing real local MCP and keyword workflows.

External providers remain blocked as recorded in P11-V. LLM-driven graph action selection, semantic memory, generated summaries, history-assisted generated answers and P13 approvals are unimplemented. Poppler and `prlimit` requirements and the three Prisma audit entries associated with `GHSA-ggr8-5vv4-36mx` remain open. The post-install audit reported no new advisories.

Nine focused P12 and P11 tests passed on Node.js 24, along with Prisma generation, TypeScript, lint and both production builds. All six migrations applied. Both existing collections remained available and there were no persistent memory sessions or checkpoint rows after activation smoke checks. Vite served the configured React API URL, and the Nest health endpoint returned the matching CORS response.

A local calculator receipt returned 42. The recovery test killed the API while a real keyword read waited on PostgreSQL, restarted it against the same database and returned the uploaded document. The tool counter recorded the interrupted and successful attempts. A second process termination interrupted deletion; retry removed messages and all associated SDK checkpoint records. Retention removed expired checkpoints while preserving in-policy history. Conversation expiration, maximum-conversation enforcement, oversized checkpoint rejection and concurrent resume denial passed.

API RSS was 131.9 MiB before checkpoint initialization, 143.6 MiB after initialization and 157.4 MiB after persistent workflows. P11-V measured 180.9 MiB under a different mixed workload. The P12 stateless P11 regression workload measured 181.9 MiB. Vite used 99.7 MiB RSS and PostgreSQL used 47.6 MiB aggregate PSS. One HTTP sample each measured 255.0 ms for calculator persistence, 20.5 ms for history and 292.2 ms for authorized recovery after restart. These local observations have no production performance implication.
