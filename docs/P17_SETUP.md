# P17 observability and usage

## Logging and traces

The API emits structured JSON to stdout. Requests carry a server-generated UUID in `x-request-id`; incoming public IDs and trace baggage are ignored. Each completion event contains timestamp, severity, operation, duration, status and outcome, request ID and OpenTelemetry trace/span IDs. The Nest logger emits fixed lifecycle events without serializing messages, stack traces or arbitrary metadata. PostgreSQL instrumentation observes query completion without serializing the statement or parameters. No request headers, URLs, bodies, prompts, document text, tokens or provider response bodies are copied into telemetry. Security audit remains a separate PostgreSQL table. MCP stdio reserves stdout for protocol messages. Local trace output from the stdio process, when enabled, uses stderr.

Manual OpenTelemetry spans cover retrieval, PostgreSQL calls through Prisma, provider HTTP, MCP tool dispatch, LangGraph nodes, approval, evaluation, security transactions and document/embedding jobs. Spans use fixed operation names. Awaited work retains async context. Same-process evaluation calls to the loopback REST and MCP HTTP servers can propagate a signed five-second trace context. The signing key is regenerated at process startup. It conveys no authorization and is never sent to an external provider. Stdio creates an independent trace, as does work restarted after a process exit. HTTP status and thrown operation errors are counted. A workflow result that reports a domain failure without throwing requires its own evaluation result for domain-level diagnosis.

The exporter is disabled by default. In local verification profiles, `AKA_TRACE_EXPORTER=local` emits completed SDK spans with their actual IDs and parent IDs. An explicitly authorized HTTPS endpoint can be configured using `AKA_TRACE_EXPORTER=otlp` and `AKA_OTLP_TRACES_URL`. Configure sampling with `AKA_TRACE_SAMPLE_RATE`. The batch queue limit is 256 spans, with batches of 32, a 250 ms schedule and an 1.8 s export timeout. Request execution does not await exports. Graceful shutdown waits at most two seconds. The logger drops operational entries during output backpressure. `OBSERVABILITY_ENABLED=false` disables measurement and tracing for comparison. No collectors or telemetry destinations are installed by P17.

## Monitoring contract

Use a current bearer token on the following routes under `/api/monitoring`.

- `GET /operations` requires platform administration. It returns process RSS, heap, external and ArrayBuffer bytes, cumulative CPU microseconds, uptime and event loop delay. Histograms use fixed duration boundaries in milliseconds, one bucket per sample. Counts restart with the process. Metrics contain no business identifiers. These are process metrics, not total host usage. Pool occupancy is unavailable through this integration.
- `GET /usage?days=7&offset=0` returns the authenticated user's own reservations and usage. `GET /collections/:collectionId/usage` requires current collection administration. Page size is 50, offset is capped at 1,000 and time range at 31 days.
- `GET /budgets` requires platform administration and returns global policies. `GET /collections/:collectionId/budgets` requires current collection administration. They return UTC windows, separate money categories and bounded warning history. Platform role alone does not confer collection access.

Usage, price versions and budget warnings survive process restart. Decimal money is serialized as strings. Verified billed amounts are null until an authorized billing integration exists. Monitoring has no unauthenticated scrape endpoint.

## Pricing and conservative budgets

P17 does not seed prices or enable paid providers. An authorized PostgreSQL operator may insert a price version only after verifying source, date, model, currency, rate and hard provider token bounds. Record the official HTTPS source and verification time/operator marker. The schema uses USD per million input/output tokens and a flat per-request fee. Insert a new version to update prices. The database rejects updating or deleting an existing version. The latest version effective and verified by database time is used. An account's actual pricing may differ from published pricing. Privileged provisioning should use the same transaction advisory lock `150074` as P15 reservations when changing policy or inserting price versions. The operator supplies a global or collection row in `monetary_policies` for `day` or `month` and a positive USD limit.

Conservative enforcement applies only to Groq chat inference with operator-verified uniform rates, hard input/output ceilings and applicable fees. The request must supply a positive `max_completion_tokens` within the recorded ceiling. Reservation uses the full verified input/output ceilings and fee, rounded upward to 12 decimal places. Each retry reserves separately. Mandatory budget policies deny unsupported endpoints, missing prices, unknown prior costs or insufficient balance. The P15 advisory lock covers both the quota and financial reservation. Reconciliation uses provider-reported counts and the original price version. Cached and reasoning counts are informational subsets for Groq and are not added twice. Gemini's usage metadata stays separate from monetary enforcement. Unsupported categories and missing counts remain unknown. Estimated cost is not verified billing.

Reserved, estimated consumed and uncertain sums are disjoint. Completed attempts without usable token data keep the reservation as uncertain. Transport uncertainty is retained across restart/cleanup. Warnings are deduplicated by scope, period, UTC window and threshold. `AKA_BUDGET_WARNING_PERCENTAGES` defaults to 50, 80 and 100. No external notification delivery is configured. Cleanup deletes in bounded batches and retains unsettled priced reservations. Settled estimates and warnings have a 90-day retention window. Exact monetary and provider invoice enforcement remain open.

## Reproduction

With Node 24, run `npm run db:generate`, `npm run db:migrate`, `npm run typecheck`, `npm run lint` and `npm run build`. From `apps/api`, run `node --test --test-reporter=spec test/observability-db.test.cjs` against a disposable migrated `p17_fin_*` database via `P17_TEST_DATABASE_URL`. This suite uses explicitly isolated arithmetic fixtures and makes no live provider requests. To verify real traces using the P16 corpus and workflows, follow the [P16 setup](P16_SETUP.md) with a new disposable database and set `P17_VERIFY_TELEMETRY=true` for `test/evaluation-db.test.cjs`. Keep logs, traces and run reports out of Git.

## Backlog

Provider usage and actual billing remain blocked without authorized credentials and records. Preserve all P16 precision, corpus expansion and review backlog, P01–P15 integration and security backlog, and the separate Personal AI Assistant roadmap. No P18 transport or dashboard work is included.

## Recorded local verification

The authenticated PostgreSQL corpus replay ran for 90.0 s including rate-limit waits and application restart. It recorded 18 passed and seven blocked, with the existing P16 precision gate failing at 0.24 against 0.60. P16's labels remain independently unreviewed. The local exporter emitted 1,459 actual spans in the captured portion of the run. Assertions checked matching request/trace IDs, parent-child relationships, signed loopback propagation, spoofed correlation header rejection, credential omission and monitoring authorization. The P14 regression additionally checked actual MCP stdio tracing, current sessions and collection boundaries. The P13 and P15 regressions passed with the existing atomic write and outbound safeguards.

| Local measurement | Result |
| --- | ---: |
| Corpus API RSS before / after | 149.3 / 196.2 MiB |
| P16 API RSS reference, different workload | 188.5 MiB |
| One monitoring read | 3.4 ms |
| Heap used at monitoring sample | 67.1 MiB |
| Cumulative user / system CPU at sample | 4.56 / 0.53 s |
| Mean / maximum event-loop delay at sample | 20.4 / 98.4 ms |
| Vite RSS | 95.6 MiB |
| PostgreSQL aggregate PSS, seven processes | 39.6 MiB |

On a loopback health-only comparison with 60 measured requests per mode and ten warmups, median latency was approximately 0.77 ms with telemetry disabled and enabled. RSS was 146.9 and 147.4 MiB, respectively. The comparison used local export and suppressed HTTP log lines, sampled separate sequential processes, and cannot isolate production request overhead. One isolated budget-fixture run measured 31.5 ms wall time for two competing reservations and 7.1 ms for two reconciliation calls. Those figures measure PostgreSQL and application behavior, with no provider interaction.

The audit reported the three inherited Prisma-related high findings and no newly reported OpenTelemetry advisory. Production security, authorized provider usage, remote OTLP collector compatibility and invoice reconciliation remain open.
