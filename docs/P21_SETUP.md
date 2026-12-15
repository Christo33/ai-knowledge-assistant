# P21 resource and lifecycle setup

Use Node.js 24, npm, and Linux or WSL2 with `flock` and `/proc`. Build with `npm ci`, `npm run db:generate`, and `npm run build`. Prepare `.env` from `.env.example` using the existing authentication and local PostgreSQL setup. The launcher reads `.env` or `AKA_ENV_FILE`, with process environment variables taking precedence.

```sh
scripts/aka start eco
scripts/aka status
scripts/aka restart rag
scripts/aka stop
```

| Mode       | Starts or enables                                                                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eco        | Compiled API and local PostgreSQL. Skips Vite, document polling, embedding polling, realtime, SSE, memory and evaluation. Documents queued through the API can be picked up after resuming in RAG mode.               |
| AI         | Compiled API and loopback Vite. Document and embedding workers remain paused. Hosted AI is blocked.                                                                                                                   |
| RAG        | Compiled API, Vite and local ingestion worker with keyword retrieval. Hosted embeddings and model-based RAG remain blocked.                                                                                           |
| Agent      | RAG services and existing local workflows. The read-only loopback MCP HTTP listener requires explicit `MCP_HTTP_ENABLED=true` and scoped credentials. The launcher leaves outbound MCP and hosted workflows disabled. |
| Docker     | RAG services plus the existing PostgreSQL Compose service. A new project volume can be initialized with explicitly configured `AKA_MIGRATE_DB=true`. API and web still run on the host.                               |
| Production | The compiled API serves the built frontend on the API listener, with no development watcher or separate frontend process. Requires a suitable HTTPS proxy for public use. Production business writes remain disabled. |

The modes select processes and opt-in workers. Existing per-request authorization, quota and approval checks continue to apply to loaded modules. There is no dynamic suspension of a running database or worker. Use mode changes to pause or resume ingestion gracefully. Jenkins and Kubernetes remain future phases.

Ports default to API 4200, Vite 4201, PostgreSQL host 5433 and MCP HTTP 4202. Override with `API_PORT`, `WEB_PORT`, `POSTGRES_HOST_PORT` and `MCP_HTTP_PORT`; align `DATABASE_URL` and `AUTH_BROWSER_ORIGIN` with the chosen ports. Rebuild the frontend with `VITE_API_URL=/api` for same-origin production hosting. Local HTTP endpoints bind to loopback. Use secure cookies and a trusted proxy for deployment.

The launcher uses an exclusive lock, private `.aka-runtime` directory, and a checkout-specific Compose project. Services are identified by PID, Linux start time, boot ID and an unlogged random process marker. Startup checks ports, waits for the managed database when requested, checks PostgreSQL migration availability and probes HTTP readiness. Existing databases are supported when `AKA_MANAGE_DB` is false. Stop drains the frontend and API in reverse order before stopping a managed database. Stop never removes a volume. After an API crash, the next start checks the recorded processes and reconstructs the service set. Ambiguous external calls are never replayed by the launcher. A process that exceeds the 30-second graceful-stop window is left running and reported. Runtime logs are private and truncated on each service start. Configure deployment log retention for long-running instances.

## Reproducing measurements

Use a fresh migrated disposable database for each run on loopback. The benchmark provisions separate test identities and a single small document, then uses the authenticated HTTP endpoints. It reserves port 4540, leaves provider calls disabled, and uses the existing quotas. Node 24 and the installed extraction tools are required.

```sh
P21_TEST_DATABASE_URL="$DISPOSABLE_URL" node scripts/benchmark.cjs
P21_CAPACITY=true P21_TEST_DATABASE_URL="$SECOND_DISPOSABLE_URL" node scripts/benchmark.cjs
```

To compare with P20, compile the baseline in a separate checkout and run the same benchmark script with its compiled API and extraction worker in their normal relative layout. `P21_API_DIST` accepts an alternate compiled API path. Provisioning, including the capacity-test accounts, is outside the timed request samples. Per request timeout is five seconds. The optional loopback capacity probe stops ramping at 384 MiB API RSS or an SSE admission timeout. It holds a short-lived lock on the disposable chunk table so actual keyword streams overlap and aborts them at each tier. It does not measure streaming throughput.

## Results and optimization

The measured Cloud runtime exposed four logical CPUs and about 33.3 GiB, so these samples do not establish capacity on the target 8 GB/eight-CPU WSL2 laptop. Each row is one run per revision. Time values are milliseconds.

| API workload                | Samples / concurrency / warmup | P20 p50 / p95 / p99     | P21 p50 / p95 / p99     | P20 → P21 successful req/s |
| --------------------------- | ------------------------------ | ----------------------- | ----------------------- | -------------------------- |
| Collection read             | 60 / 3 / 5                     | 19.44 / 49.31 / 53.86   | 23.63 / 33.55 / 64.72   | 135.04 → 119.78            |
| Monitoring                  | 30 / 2 / 3                     | 5.11 / 7.41 / 7.67      | 5.54 / 8.70 / 9.07      | 370.61 → 333.69            |
| Keyword retrieval           | 3 / 1 / 0                      | 25.72 / 35.26 / 35.26   | 35.42 / 39.17 / 39.17   | 37.51 → 27.71              |
| Explicit knowledge workflow | 2 / 1 / 0                      | 55.87 / 106.33 / 106.33 | 60.01 / 111.64 / 111.64 | 12.33 → 11.65              |

Both runs had zero HTTP errors and zero timeouts across the 95 timed requests each. The two- and three-request tail percentiles are sample maxima. The summed timed workload took about 0.77 seconds before and 0.87 seconds after. Other local verification was active during part of the measurements.

The idle worker opened nine claim cycles in a nine-second P20 idle sample. Bounded backoff reduced that to three cycles. Upload and retry wake the single worker after the write commits. The fallback poll interval is at most four seconds, so jobs enqueued through another process or lease recovery can wait longer. One upload-to-terminal observation improved from 535 to 211 ms. The queue read plan used an index-only scan at both revisions, with 0.061/0.128 ms execution on the tiny fixture. No new index was justified. The observed application DB-operation aggregate was 473 operations and 1,917 ms before versus 446 and 1,908 ms after. The PostgreSQL connection snapshot showed four connections to the test database both times.

API idle RSS was 148.6 → 155.7 MiB and post-workload RSS 196.3 → 192.8 MiB. Heap used was 74.5 → 99.9 MiB. CPU accumulated 4.48 → 3.61 CPU seconds over API uptimes of 13.22 and 12.05 seconds. Mean/max event-loop delay was 20.84/208.27 → 20.51/116.92 ms. A separate P21 snapshot measured Vite at 119.2 MiB RSS and PostgreSQL at 92.0 MiB aggregate PSS across eight processes. One observation per revision cannot establish overall improvement.

Actual WebSocket connections attained 1/10/25/50 with API RSS 238.6/242.9/242.9/243.0 MiB after fixture account provisioning. Each tier ramped from its prior count in roughly 39/153/167/301 ms. SSE returned authenticated HTTP 200 for 1/2/5/10 concurrent stream admissions, with 243.1/243.2/244.2/245.0 MiB RSS and roughly 54/78/193/385 ms admission time per tier. These are local protocol samples. Production throughput, sustained capacity and browser behavior remain pending.

Docker reported configured limits of 512 MiB and one CPU. On this verification daemon, the cgroup driver reported `none` and container-visible limits were 32 GiB and four CPUs. Per-container enforcement was therefore unavailable in this run. Verify effective cgroups on the target Docker/WSL2 environment before relying on the configured limits.

## Verification and open acceptance

Local smoke tests exercised all six modes, repeated start and stop, occupied-port refusal, production static serving, API termination and recovery, and Docker restart with its volume retained. No migration was added. Both original collection IDs and all twelve migrations survived an actual PostgreSQL restart. TypeScript, lint, production builds and 21 focused tests passed using the existing generated Prisma client. Fresh Prisma generation was blocked by an HTTP 403 from the Prisma engine checksum endpoint. The audit still reports four dependency-path entries for the inherited GHSA-ggr8-5vv4-36mx advisory. P16's persisted 0.24 Precision@5 against 0.60 and independently unreviewed labels remain unchanged.

Chromium sandbox support was not changed. P18/P19/P20 browser acceptance, public WSS, multi-instance delivery, hosted-provider capacity and billing remain pending or blocked. P19 still buffers validated output and lacks durable partial-token replay. P20's memory credential reissuance and standalone chat history limitations remain. The Prisma audit backlog is unresolved. The Personal AI Assistant roadmap remains separate.
