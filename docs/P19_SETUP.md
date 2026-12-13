# P19 authenticated server-sent events

## Initiation, ownership and recovery

Set `SSE_ENABLED=true` to enable the API routes. Initiate one execution with `POST /api/streams/:collectionId`, a P14 bearer token, JSON content type and an `X-Execution-Key` UUIDv4. Generate a fresh key only on explicit user initiation. The server generates the execution ID and stream ID. It admits through P15 and uses a PostgreSQL transaction to acquire the execution lease. Session and key uniqueness prevent a duplicate POST or replay after process restart. The current user, session and collection must match on both `GET /api/streams/:collectionId/:key` and `DELETE /api/streams/:collectionId/:key`. Collection permissions are rechecked. A key identifies a request but confers no access. URLs never carry tokens.

Supported inputs are `{ "mode": "keyword", "query": "…" }` and `{ "mode": "generation", "provider": "groq", "prompt": "…" }` with `gemini` as the other configured provider. Keyword retrieval uses PostgreSQL and returns up to five scoped document/chunk references without excerpts or search terms. Generation is an ungrounded structured-answer operation. P15 validates the approved destination and scoped policy, supported model, token budget, and explicit collection-inference authorization. Only set `X-Allow-Collection-Inference: true` upon authorized opt-in. External activation remains blocked by default and no provider fallback is selected.

Socket.IO continues to deliver P18 business invalidations. SSE carries one execution, with typed `started`, `heartbeat`, `provider_delta`, `usage`, `completed`, `cancelled`, and `error` events. Each uses a generated event ID and schema version 1. Native fragments are encoded as data only after the entire structured response passes validation. The final result is authoritative only on `completed` or from REST. A failed, cancelled or interrupted response does not persist a successful answer. Existing RAG and its citation checks are unchanged. Hidden reasoning, incomplete tool arguments, prompts and credentials are excluded from the event contract.

Use `useExecutionStream` with the existing in-memory P14 credential getter. It uses authenticated fetch and a bounded SSE reader, consumes duplicates without replacing terminal state, and exposes structured final results for escaped React text rendering. Cancel requests the authorized DELETE then aborts the reader. Unmount aborts the transfer. Recovery issues at most three jittered REST reads per cycle and never POSTs. After a process kill a running execution becomes interrupted when its lease expires. The UI may explicitly refresh status after that deadline. Old request keys are retained for seven days. There is no durable partial-token replay and no automatic non-streaming fallback.

## Limits and transport

The API keeps its existing listener. Browsers must use the configured trusted Origin. Loopback development may use HTTP without forwarded headers. Public deployments require HTTPS termination, with any trusted TLS proxy explicitly configured through the existing `REALTIME_TRUST_LOOPBACK_TLS_PROXY` policy. Keep the backend inaccessible except through the loopback proxy, overwrite forwarded protocol headers, and disable proxy buffering and response compression for SSE. Responses set `text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-store, no-transform` and `X-Accel-Buffering: no`. Public proxy behavior is unverified.

Defaults are ten streams globally, one per user, 60 seconds total, a 15-second heartbeat, a three-second drain timeout, and 15 seconds of provider read inactivity. The existing stricter provider duration and concurrency limits still apply. The server accepts up to 8 KiB JSON, limits individual emitted SSE events to 8 KiB, and bounds pending and total output at 64 KiB. Current permission checks use a shared timer and precede sensitive delivery. PostgreSQL keyword reads have a five-second statement timeout. Socket loss stops the execution response promptly. SQL work may take up to its database deadline to unwind. A slow writer is disconnected. Pending provider bodies receive AbortSignal and cannot be retried by this transport.

## Provider protocols and accounting

Gemini uses `streamGenerateContent?alt=sse`. Groq sends `stream: true` at the approved chat-completions endpoint, uses JSON object mode, and validates the stop reason followed by `[DONE]`. Usage can appear on Groq's top-level usage or its documented `x_groq.usage`. Gemini requires `STOP` and parses actual `usageMetadata` when available. The parser bounds frame, stream and text sizes, and filters thoughts or rejects tool/executable content. Upstream interrupt, malformed completion or timeout leaves a conservative uncertain reservation. P17 still uses the historical price version where supported. Missing usage remains unknown. Local cancellation does not establish what a provider billed. No hosted call was issued during verification. [Official Gemini SDK](https://github.com/googleapis/js-genai/blob/main/src/models.ts) · [Official Groq SDK](https://github.com/groq/groq-typescript/blob/main/src/resources/chat/completions.ts)

## Reproduction

Use Node.js 24 and run `npm run db:generate`, `npm run db:migrate`, `npm run typecheck`, `npm run lint`, and `npm run build`. From `apps/api`, run `node --test --test-reporter=spec test/sse-protocol.test.cjs test/sse-db.test.cjs test/sse-ledger.test.cjs`. Set `P19_TEST_DATABASE_URL` to a migrated disposable `p19_sse_*` database, `P19_LEDGER_DATABASE_URL` to a separate migrated disposable `p19_ledger_*` database on the same PostgreSQL service, and `P19_FIXTURE_DIR` to a directory containing the pinned P16 pgvector README as `p16-pgvector-README.md`. The ledger and native parser tests use controlled transport and arithmetic fixtures only. The keyword stream runs real application SQL. For the React harness, use an isolated jsdom install and set `P19_DOM_MODULE` when invoking `node apps/web/test/streaming.test.cjs`.

P19 adds one migration. It preserves the P16 failed Precision@5 gate, independently unreviewed corpus, P18 browser and capacity backlog, and the separate Personal AI Assistant planning branch. Earlier P01–P18 security, provider, usage and production backlog remains open.

## Recorded local verification

The real HTTP/PostgreSQL suite completed a public-document keyword stream and verified the latest authorized REST result. It exercised per-user and global admission limits with a configured two-stream test cap, JWT and Origin denial, ownership isolation, heartbeat, cancellation, disconnect, deadline, live membership removal, and process-kill recovery without replay. The original completed result and request key survived restart. Controlled transport fixtures verified malformed and fragmented provider frames, upstream abort propagation, bounded writable backpressure, and atomic P15/P17 ledger behavior. No fixture was used as evidence of live hosted streaming.

The React hook/reader passed an isolated DOM harness for fragmented UTF-8, duplicate suppression, cancellation cleanup and REST-only recovery. The headless Chromium startup probe timed out, so browser verification is pending. Run the harness with `npm install --prefix /tmp/aka-p19-dom --no-save jsdom@31.2.0` and `P19_DOM_MODULE=/tmp/aka-p19-dom/node_modules/jsdom node apps/web/test/streaming.test.cjs`.

| Local observation                                                        |                              Result |
| ------------------------------------------------------------------------ | ----------------------------------: |
| API-only idle RSS, SSE off / on, with Socket.IO enabled                  |                   157.3 / 157.6 MiB |
| P18 idle API reference with Socket.IO enabled                            |                           157.5 MiB |
| API RSS during real verification, before work / one stream / two streams |           146.4 / 196.0 / 200.2 MiB |
| First local event, single sample                                         |                             38.8 ms |
| Cancellation / client-disconnect cleanup, one sample each                |                      19.9 / 16.1 ms |
| Heap used at post-restart monitoring sample                              |                            91.1 MiB |
| CPU user / system at post-restart sample                                 |            2.26 / 0.31 s cumulative |
| Event-loop delay mean at post-restart sample                             | 20.6 ms at 20 ms monitor resolution |
| PostgreSQL query durations, 561 mixed calls including authorization      |                         1.8 ms mean |
| Vite RSS / PostgreSQL aggregate PSS                                      |                     92.6 / 88.2 MiB |

The API-only comparison used separate processes and ten health calls per mode. The one- and two-stream observations include fixture provisioning, ingestion and authorization work between samples. Five- and ten-stream measurements were not taken. The stricter local retrieval limits remained in force. These measurements do not estimate model latency, token rate, or production capacity.

The additive migration applied on fresh and retained databases. Both existing collections and all twelve migration records are present. A before/after hash comparison confirmed preserved P16 run and outcome rows. Focused P12–P18 and P19 checks passed. The audit reported the three inherited Prisma-related findings and no new advisory. Express is pinned at the version already installed by Nest for the route-specific bounded JSON parser.
