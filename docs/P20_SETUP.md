# P20 React workspace

The React workspace uses TypeScript, Material UI, and route-level lazy loading. Production deployment should serve the built web app and route `/api` and `/socket.io` through the same HTTPS origin. Configure the P14 trusted browser origin and deploy with secure refresh cookies. Keep proxy buffering and compression disabled for SSE, and forward WebSocket upgrades. For local development, Vite proxies both paths to the API on loopback port 4200. An explicit `VITE_API_URL` can select an authorized API origin.

| Route          | Data and permissions                                                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `#/chat`       | Collection keyword retrieval, reference excerpts, optional authorized hosted RAG and P19 streaming, and P12 conversation history and recovery |
| `#/documents`  | Collection selection, admin collection changes, document upload and state, retry and deletion, and embedding configuration                    |
| `#/workflows`  | Explicit keyword and calculator LangGraph operations, actual outcomes, and transient workflow invalidations                                   |
| `#/approvals`  | Current-session proposals, permitted reviewer decisions, and read-only support tickets                                                        |
| `#/evaluation` | Dataset versions, run reports, coverage, and acceptance gates where evaluation mode and collection membership permit                          |
| `#/monitoring` | Personal usage, permitted collection budgets, and platform-only summaries and global budgets                                                  |

The API makes every authorization decision. The workspace obtains the current role from the protected self-membership endpoint. Proposers can list proposals for a conversation only with the authenticated session that owns the proposal and the scoped P12 credential. Approval arguments come from the immutable server proposal. Production ticket execution stays disabled, and the web app has no access to the private verification socket.

Access and scoped memory credentials are held in memory. P14's HttpOnly refresh cookie and CSRF request header govern browser refresh. The access-token coordinator deduplicates in-tab refresh and uses Web Locks where supported to serialize cookie requests. Logout or a detected session change clears private state and aborts scoped requests. Reload can restore the P14 login from the cookie, but P12 does not provide reissuance of the prior browser-held memory credential. Existing conversation records remain in PostgreSQL and are inaccessible to a new memory credential.

The workspace renders document titles, retrieved excerpts and model output as escaped text. External citation anchors accept only HTTP(S) URLs without embedded credentials. REST state is authoritative. Socket.IO serves as an invalidation signal and the existing P18 hook provides bounded fallback refresh. P19 generation uses one execution ID, cancellation, and authoritative status recovery without automatically replaying generation. Hosted output is buffered and validated before delivery. Durable partial-token replay and standalone chat history are unavailable.

## Verification

Run `npm ci`, `npm run db:generate`, `npm run typecheck`, `npm run lint`, and `npm run build` on Node.js 24. Apply the existing migrations with `npm run db:migrate`. For the mounted React integration, run the following against an empty, disposable, migrated `p20_ui_*` PostgreSQL database. Use a separately installed jsdom and its absolute module path.

```sh
P20_TEST_DATABASE_URL="$DISPOSABLE_DATABASE_URL" P20_DOM_MODULE="$JSDOM_PATH" \
  node --test apps/web/test/dashboard.test.cjs
```

The mounted test uses actual HTTP endpoints and database records, with a DOM harness for UI interaction and simulated cookie transfer. It provides no browser-layout, browser cookie enforcement, keyboard-order, or assistive-technology acceptance.

Chromium 156 could resolve its shared libraries, with 17 GiB of shared memory, a process limit of 136275, and a file-descriptor limit of 16384. The bounded headless startup probe aborted before rendering. The setuid sandbox helper was owned by `nobody:nogroup`, while Chromium requires root ownership and mode 4755. A separate user-namespace probe failed because `/proc/self/uid_map` was read-only. Sandbox protections stayed enabled. Desktop and 360px mobile browser, keyboard, browser memory and navigation performance verification remain pending.

The Vite production build measured 475.44 kB raw / 148.41 kB gzip for the shared entry including React and Material UI. CSS was 1.74 / 0.82 kB. The route chunks ranged from 3.29 / 1.54 kB (workflows) to 20.37 / 7.34 kB (chat), excluding shared route dependencies. The shared real-time chunk containing Socket.IO was 44.43 / 14.12 kB. Rollup pre-minification rendered sizes across chunks were approximately 654 kB for React DOM, 346 kB for Material UI, 93 kB for MUI System, 51 kB for Engine.IO and 40 kB for Socket.IO Client. These figures describe build inputs after tree shaking and are distinct from transfer sizes. A single local dev transform measured 123.0 MiB Vite RSS, and a separate database snapshot measured 69.0 MiB aggregate PostgreSQL PSS across ten processes. P19 reported 92.6 MiB and 88.2 MiB respectively under different workloads.

The mounted React test passed real P14 sign-in and sign-out, cross-collection direct API denial, account-switch isolation, upload and extraction, keyword retrieval, conversation persistence, an explicit knowledge workflow, read-only ticket empty state, scoped usage and evaluation gating. The native API suites passed P14 JWT and revocation tests, P13 proposal/decision and own-proposal isolation, P15 security, P17 budget arithmetic and concurrency, P18 Socket.IO, and P19 SSE cancellation, disconnect, restart and durable ledger checks. The P16 persisted report digest and failed gate matched the earlier baseline. The existing database still had both collections and twelve applied migrations. All twelve migrations also applied to disposable databases.

In one mounted DOM run, sign-in and initial protected document data took 1.06 seconds. The API used 168.4 MiB RSS before the interaction sequence and 201.1 MiB after it. P19 reported 157.6 MiB at idle under a different setup. These are single local observations. Browser rendering and browser memory were unavailable. The audit reported four dependency-path entries for the existing Prisma advisory GHSA-ggr8-5vv4-36mx. No new UI-package advisory was reported.

## Open acceptance

Provider activation, native hosted streaming, model usage and verified billing remain blocked. Unknown monetary amounts are kept distinct from measured usage and estimated cost. P16's 0.24 Precision@5 result against 0.60 and independently unreviewed labels remain unchanged. P18 browser and 25–50 connection verification and P19 browser and five- and ten-stream verification remain open, along with public HTTPS/WSS and the buffered-output limitation. Existing security, provider, deployment and performance backlog and the separate Personal AI Assistant roadmap remain in force.
