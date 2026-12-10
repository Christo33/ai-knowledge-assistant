# P08 native read-only tool calling

Use Node.js 24 and the existing [P02 database setup](P02_SETUP.md), [P03 provider setup](P03_SETUP.md), [P04 ingestion setup](P04_SETUP.md), [P05 embedding setup](P05_SETUP.md), [P06 RAG setup](P06_SETUP.md), and [P07 retrieval setup](P07_SETUP.md). P08 uses the existing dependencies and database migrations. The P02 laptop cgroup check and live P03–P07 provider checks remain open. PDF ingestion still requires Poppler and `prlimit`.

## Run the agent

Send `POST /api/agent/run` with the existing `X-API-Key` header and a JSON body. Development Swagger documents the route.

```json
{"collectionId":"<collection-uuid>","provider":"groq","question":"What does runbook KB-42 say about recovery?"}
```

The question limit is 2,000 characters. Choose an authorized server-configured model with native function calling and set `GEMINI_TOOL_CALLING_ENABLED=true` or `GROQ_TOOL_CALLING_ENABLED=true` for its provider. Both flags default to false. A configured model without opt-in returns 422. A provider without credentials returns 503. A provider that rejects the native request returns an upstream error. The agent relies on official native messages and validates JSON only as arguments or a final answer. [Gemini function calling](https://ai.google.dev/gemini-api/docs/function-calling) · [Groq tool use](https://console.groq.com/docs/tool-use)

| Tool | Arguments and scope |
| --- | --- |
| `search_knowledge` | `query` up to 2,000 characters, optional `mode` and `topK` from 1–5. Defaults to vector and three results. Keyword search works without embedding credentials. Hybrid uses the P07 fallback setting and reports the actual mode. |
| `list_documents` | Optional `limit` from 1–10 and `offset` from 0–1,000. Defaults to five from offset zero. Returns metadata receipts. |
| `get_document` | `documentId` UUID, optional `fromChunk` from 0–10,000, and optional `limit` from 1–3. Defaults to two excerpts starting at chunk zero. The document must be completed and belong to the request collection. |
| `calculate` | `operation` is `add`, `subtract`, `multiply` or `divide`, with finite numeric `left` and `right` operands. Division by zero and non-finite results are rejected. |

## Permissions, evidence and limits

The API-key guard establishes authentication on the server request. The server confirms the collection and grants only the permissions needed by the registered read tools. The temporary key still grants access across collections and provides no per-user authorization. Tool arguments cannot supply identity, roles, permissions or a collection override. Dispatch checks the permission and read/write classification on every call. Future RBAC or approval can extend the backend policy.

Gemini replays original model parts and thought signatures, followed by function responses in call order. An upstream function ID is returned when present. Groq replays the assistant message with original tool-call IDs and arguments, then the matching tool messages. The agent executes calls sequentially, rejects repeated IDs and equivalent normalized calls, and reserves its last round for a final answer.

Tool declarations come from local Zod schemas. The dispatcher independently validates arguments and results, and returns sanitized failure codes. Only successful results receive request-scoped source IDs. Final claims require an exact source ID and quote from the received tool excerpt. The server resolves citation metadata and rechecks document, chunk or embedding eligibility before replay and return. Execution receipts come from the server. Citation validation verifies provenance and quote membership, while factual entailment remains a model limitation. Prompts and tool output can carry untrusted instructions. The model receives scoped data, and backend permission checks govern execution independently.

The agent admits two concurrent requests and uses rolling limits of five per minute and 50 per day. It permits five tool calls, four LLM rounds and at most five provider attempts including retries. Arguments are capped at 2 KiB and individual results at 8 KiB, with 24 KiB of cumulative tool results. It reserves up to 512 output tokens per provider attempt, with a cumulative reservation of 2,560. Cumulative serialized input is capped at 65,536 estimated tokens using UTF-8 bytes and framing overhead, with every round checked against the configured model context. The total deadline is 60 seconds and individual tools time out after ten seconds. Disconnects cancel provider and retrieval fetches. An in-flight read-only database operation may finish after cancellation.

Every model attempt shares the P03 concurrency and provider quota. Knowledge search shares P07 retrieval admission. Provider usage is returned only when reported. The in-memory limits reset on restart and are unsuitable for durable billing control.

## Verify

```sh
npm run typecheck
npm run lint
npm run build
npm run test:agent -w @aka/api
```

Set `P08_TEST_DATABASE_URL` to a dedicated PostgreSQL database with the existing migrations and run `npm run test:agent:db -w @aka/api`. The suite uses real collection and document records with synthetic inputs and mocked provider transports. It checks native continuation, scope, dispatch safeguards, limits, and citation revalidation. Live Gemini and Groq tool calling remains blocked until authorized credentials and confirmed free or approved access are available. Stop the API and Vite, then run `docker compose stop` to retain PostgreSQL data.

The cloud benchmark measured 0.035 ms p50 and 0.095 ms p95 over 100 local calculator dispatches. Over 50 in-process two-round runs with mocked model output, orchestration took 0.129 ms p50 and 0.249 ms p95. Five one-round loopback HTTP requests with real PostgreSQL authorization and a mocked provider took 6.4 ms p50 and 9.4 ms maximum. These samples exclude live provider latency.
