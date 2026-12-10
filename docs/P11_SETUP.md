# P11 bounded LangGraph workflows

P11 implements the permanent [Real-world Implementation Policy](MASTER_PLAN.md#permanent-real-world-implementation-policy). It uses the official LangGraph.js `1.7.8` and LangChain Core `1.5.4` releases, pinned in the lockfile. npm reports Node.js 18+ and 20+ respectively. LangGraph's declared Core peer range is `^1.3.4`. Verification used Node.js 24.22.3. The existing Gemini, Groq, embedding, Tavily and MCP integrations continue to supply the actual provider operations.

## Architecture and state

Nest compiles an official `StateGraph` once during module initialization. Its `StateSchema` holds the generated request ID, authorized collection UUID, question, routing method, intent, ordered plan, execution results, evidence, citations, budget reservations, errors and final status. The original question remains in graph state and is omitted from the response. Each invocation uses separate state and a request-local authorization and cancellation context. No credentials or permission grants are placed in graph state. No checkpoints, conversation history or telemetry transport are configured. SDK tracing is disabled for the graph invocation. The legacy `LANGCHAIN_TRACING` setting blocks workflow execution when set.

Edges move from routing to knowledge, research or action, then to final validation. Combined workflows always start with knowledge and can include explicitly approved research or an action, in that order. Execution is sequential. Explicit workflows use fixed edges without classification. The optional semantic router gets one provider attempt to return a strict intent enum. The server derives a plan from that enum and the caller's approved options. The classifier cannot provide nodes, tool names, tool arguments or permission grants.

- **Knowledge** defaults to keyword retrieval through the existing scoped tool dispatcher. `knowledge.answer: true` uses the existing RAG service to generate a grounded answer when an authorized provider and evidence are available. The retrieval-only result preserves excerpts and retrieval mode. Grounded answers are identified separately under `grounded`, with the existing RAG abstention and citation behavior. Keyword mode works without embedding credentials.
- **Research** invokes P10's `search_web` tool with the exact public query the caller approved. Documents, ticket results, the original workflow question and conversation data are excluded from this outbound request. External results retain their provider, URL and snippet.
- **Action** invokes one approved local read tool or one administrator-approved P10 MCP tool for the collection. MCP uses the exact caller-approved arguments. Local tools support collection search, document listing and retrieval, ticket listing and retrieval, and calculator arithmetic. The shared dispatcher enforces validation, read-only permissions and equivalent-call deduplication.

Final validation checks tool receipts, scoped provenance, unique citation IDs and evidence freshness where the tool supplies a recheck. RAG verifies source identifiers and quoted evidence against the supplied context before returning a generated answer. Citation validity establishes provenance and quote matching. It does not establish factual correctness. Evidence and snippets remain untrusted data.

## API and activation

Send `POST /api/workflows/run` with the existing server API key in the `X-API-Key` header.

```json
{
  "collectionId": "d2a75c66-4a1e-4db2-9540-b159aa24690b",
  "question": "Find the workstation onboarding guide",
  "workflow": "knowledge",
  "knowledge": { "mode": "keyword", "answer": false, "topK": 3 }
}
```

Use `workflow` values `knowledge`, `research`, `action`, `combined` or `auto`. The default is `knowledge`. For research, send `webResearchQuery` with the exact public text. For a local action, send `action` with `name` and `arguments`, for example `{ "name": "calculate", "arguments": { "operation": "multiply", "left": 6, "right": 7 } }`. A remote action uses `remoteTool` with its approved namespaced name and exact flat arguments. Configure remote servers and approved tools as described in [P10 setup](P10_SETUP.md).

Set `WORKFLOW_EXTERNAL_AI_ENABLED=true` only for explicitly approved LLM or embedding access. Select the configured `provider` for `auto` and for grounded answers. [P07 setup](P07_SETUP.md) describes retrieval modes and the explicit hybrid fallback setting. Research requires independent P10 Tavily configuration and caller approval. No workflow starts a paid fallback provider. The API key grants collection-wide access and supplies no user-level permissions. Keep inbound MCP local.

Completed retrieval may produce zero records. `completed` means the requested operations finished. `partial` identifies successful results alongside a blocked or failed operation. `blocked` indicates unavailable authorization, configuration or quota. `failed` covers execution and validation failures, including deadlines. `cancelled` covers disconnect or shutdown and releases no unvalidated partial results. Malformed requests and failed API authentication use ordinary HTTP client errors.

Each process admits up to two workflows at once, with five admissions per minute and 50 per day. Each invocation limits graph node executions to 12, provider attempt reservations to four, tool calls to five and wall time to 60 seconds. A generated final answer reserves at most 512 output tokens. Returned retrieval evidence remains bounded by existing tool and RAG limits. Provider reservations count retry and token-count operations. Shared provider, retrieval, research and dispatcher limits still apply. Disconnect and shutdown propagate cancellation to cancellable operations. Existing PostgreSQL queries may settle after cancellation, while shared service limits continue to hold.

## Verification and remaining work

Run `npm run test:workflow -w @aka/api` after building. These isolated tests cover state isolation, semantic routing validation, permissions, malformed receipts, budget exhaustion, cancellation, citation scope and failure recovery. Run `npm run test:workflow:db -w @aka/api` with `P11_TEST_DATABASE_URL` set to a dedicated migrated database. The integration test uses the real API upload worker, PostgreSQL keyword retrieval and document reads, and the real P09 Streamable HTTP server and P10 client. No synthetic ticket was added to the persistent database.

- **LIVE VERIFIED — local.** LangGraph explicit and combined routing, PostgreSQL ingestion and retrieval, authorized document reads, P09/P10 MCP calculator execution and the empty ticket listing.
- **BLOCKED.** Existing ticket content verification because the persistent collection database had no tickets.
- **IMPLEMENTED — LIVE VERIFICATION PENDING.** Semantic classification, embeddings, generated RAG answers, native tool calling and external Tavily research. Authorized credentials and approved live access were unavailable. No external AI requests, live token usage or cost were recorded.
- **NOT IMPLEMENTED.** Persistent graph checkpoints, memory and write operations.

Six isolated P11 tests, one live local P11 integration test and 78 focused P01–P10 regression tests passed, along with TypeScript, lint and production builds. Prisma regenerated and all five migrations applied in the disposable database. Chromium rendered “API online.” Both persistent collections remained available and the persistent database still had zero documents and tickets.

Five loopback keyword workflows, including real database retrieval and HTTP, measured 28.7 ms median and 47.4 ms max. API RSS in the P11 integration process was 138.8 MiB immediately before graph compilation, 138.8 MiB afterward and 175.4 MiB after the mixed workflow run. P10's 177.4 MiB reading came from a different workload centered on MCP protocol tests. Idle P11 API RSS was 147.0 MiB. Vite used 113.8 MiB RSS and PostgreSQL used 35.1 MiB aggregate PSS. These samples describe local runtime behavior and do not measure external LLM latency.

The full npm advisory scan found no new entries. Three existing high entries remain associated with the DeepmergeTS advisory through Prisma's config dependency. See [P10 audit triage](P10_SETUP.md#prisma-advisory-triage). Retain the P02–P10 backlog, including laptop resource enforcement, live external provider and MCP verification, and Poppler and `prlimit` requirements for PDF ingestion.
