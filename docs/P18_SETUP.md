# P18 authenticated real-time invalidation

## Transport and authentication

Set `REALTIME_ENABLED=true` to enable Socket.IO at `/socket.io` on the existing API listener. The namespace is `/realtime`. Use a current P14 access token in `auth: { token }`. Keep it in memory. The gateway discards the handshake credential after validation, retains only trusted identity and expiry, and checks the current PostgreSQL session/account during subscription, controls, delivery and shared periodic revalidation. Handshakes and every Engine.IO request require the exact configured browser Origin. Token query parameters and unexpected Engine.IO query keys are rejected.

For public deployment, terminate TLS at a trusted proxy and keep the backend loopback-only. Enable `REALTIME_TRUST_LOOPBACK_TLS_PROXY` only when the proxy overwrites `X-Forwarded-Proto` and rejects plaintext public transport. The backend validates the proxy peer is loopback, the forwarded protocol is HTTPS and the browser Origin matches the configured HTTPS origin. Preserve the Origin header, allow Upgrade and polling, and keep proxy timeouts compatible with Engine.IO heartbeats. Local HTTP is limited to a loopback browser Origin and loopback peer. Clients without Origin are denied. These proxy requirements have not been verified against a public HTTPS deployment.

## Control messages and authorization

Send only `control` with `{ action, scope: { resource, collectionId } }`. Supported actions are `subscribe`, `unsubscribe`, and `sync`. A successful subscription or sync returns `{ ok: true, resync: true }`. Authorization failures return safe generic codes. Unknown event names disconnect the sender. Subscription keys are derived on the server. They index matching subscribers in this instance and never act as proof of access.

Document and embedding events require current collection read access. Evaluation events require collection management permission and are sent only to the run owner. Budget warnings require collection management permission and are emitted only when a warning row is actually inserted. Usage and transient workflow notifications are limited to the initiating user and session. Approval invalidations require current proposal/review permissions and an extra row-level check. A proposer must use the initiating session, while reviewers require current approval permission and an application-visible proposal. Platform administration alone confers no private collection access. The socket exposes no production writes.

## Event contract and synchronization

The `change` event carries schema version 1, a generated event UUID, UTC timestamp, `resource.invalidated`, collection ID, resource type/ID, and a commit indicator. Evaluation outcome invalidations include the actual persisted cursor. Workflow phases and outcomes reflect real local execution and are marked transient. Document, embedding, approval and budget changes invalidate their corresponding REST views after commit. Denied monetary reservations can emit a private transient denial. Events omit document bodies, prompts, filenames, tool arguments, provider responses and session credentials. Worker recovery driven only by database lease expiry or changes from another process may need a REST refresh.

The React `useRealtimeResource` hook accepts a stable P14 in-memory credential getter and a stable authorized REST snapshot callback. It shares concurrent credential requests that use the same getter. On connect, it subscribes first and then fetches a snapshot. Events invalidate the snapshot and make an older in-flight response ineligible to replace it. Duplicate and out-of-order events may cause refetches. They cannot install event bodies as authoritative state. The hook provides bounded exponential Socket.IO reconnect with jitter and independent REST-only fallback. The fallback polls every ten seconds by default, suspends while the tab is hidden, and stops after successful synchronization. The snapshot callback must honor its `AbortSignal`. Clients recovering from expired access use the existing P14 refresh endpoint via the credential getter.

The gateway provides best-effort invalidation only. No connection-state recovery, durable replay or exactly-once guarantee is implied. Queue overflow emits `resync_required` and discards queued invalidations. Slow clients get a resync indication when writable or are disconnected. Reconnecting clients reauthenticate and resubscribe. Use authoritative REST for documents, embeddings, approvals, evaluations and budgets. Standalone workflow progress is transient. Existing durable execution APIs retain their own state and permissions. A single instance is supported. Multiple instances would require a reviewed shared delivery design and deployment routing for polling sessions.

## Limits and measurements

Defaults are 50 connections globally, three per user, two per session, ten subscriptions per socket, 20 control messages per minute and 30-second shared session revalidation. Configuration can reduce these values within bounded limits. There are four concurrent namespace authentications, one pending control per socket, an 8 KiB Engine.IO message cap and 64 pending invalidations. A shared sweep handles token expiry and current sessions, with no per-socket polling timer. PostgreSQL authorization rechecks remain bounded by the single API process, connection cap and Prisma pool.

Run `npm run db:generate`, `npm run typecheck`, `npm run lint` and `npm run build` under Node 24. In a disposable migrated PostgreSQL database named `p18_live_*`, run from `apps/api`:

```sh
node --test --test-reporter=spec test/realtime-db.test.cjs
```

Set `P18_TEST_DATABASE_URL`, `P18_APP_COMMIT` and `P18_FIXTURE_DIR`. The fixture directory contains the pinned pgvector README used in [P16](P16_SETUP.md). Finance verification uses isolated ledger arithmetic fixtures and makes no provider request. Hosted embedding completion, external providers, P17 invoice and remote telemetry verification, P16 independent labeling and failed precision acceptance, earlier security/deployment tasks, and the separate Personal AI Assistant roadmap remain open.

## Recorded local verification

The integration suite connected authenticated clients over actual WebSocket and Engine.IO polling, ingested a real pinned document, queued embedding jobs without activating a provider, ran explicit keyword and calculator workflows, recorded an approval and separate rejection, advanced a persisted evaluation run, and emitted a budget warning from the PostgreSQL arithmetic fixture. It checked same-collection user/session isolation, foreign collections, missing membership for a platform operator, revoked membership, logout, expired/forged tokens, malicious Origins, forged controls, oversized messages, connection/control limits, slow delivery, and closure during an isolated authorization-storage failure. A fresh API process accepted a refreshed P14 credential and the client resubscribed and read authoritative REST state.

The React fallback passed with the real API's Socket.IO gateway disabled in an isolated DOM harness. The latter also checked stale responses and duplicate invalidation coalescing against an isolated transport fixture. A headless browser smoke run timed out. Reproduce the DOM harness with a test-only jsdom install outside the project:

```sh
npm install --prefix /tmp/aka-p18-dom --no-save jsdom@31.2.0
P18_DOM_MODULE=/tmp/aka-p18-dom/node_modules/jsdom node apps/web/test/realtime.test.cjs
```

One paired idle comparison after ten health requests measured 150.8 MiB RSS with the gateway disabled and 157.5 MiB with it enabled. An instrumented integration process (including clients and test runner) measured RSS 187.2 MiB before connections, 207.7 MiB after one, and 278.5 MiB at ten. The connection measurement includes provisioning, corpus processing and other work between samples. P17's 196.2 MiB API measurement used a different workload. Twenty-five and 50 concurrent authorized clients were not measured. Vite RSS was 95.6 MiB and PostgreSQL aggregate PSS was 72.8 MiB across six processes.

In the measured integration run, the first handshake took 14.3 ms, six later handshakes ranged from 2.8 to 54.5 ms, the first upload-to-event observation took 68.6 ms and refreshed reconnect plus REST resync took 36.0 ms. The process sample showed 88.0 MiB heap used, 3.46 s cumulative CPU, and 20.8 ms mean event-loop delay at 20 ms monitor resolution. Observed queries averaged 2.1 ms across 642 calls, including authorization and fixture preparation. These are limited local samples.

No migration was added. Eleven migrations and both existing collections remain present. The P16 preserved result still fails Precision@5 at 0.24 against 0.60 and labels remain independently unreviewed. The dependency audit reported only the three inherited Prisma findings.
