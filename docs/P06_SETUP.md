# P06 collection-scoped RAG

Use Node.js 24 and the existing [P02 database setup](P02_SETUP.md), [P03 generation setup](P03_SETUP.md), [P04 ingestion setup](P04_SETUP.md) and [P05 index setup](P05_SETUP.md). P06 adds no dependencies, database tables or migrations. PostgreSQL must have the existing P02–P05 migrations. P04 still needs Poppler and `prlimit`. P02 laptop resource enforcement and live P03–P05 provider verification remain open.

## Ask a question

Send `POST /api/rag/ask` with `Content-Type: application/json` and the existing `X-API-Key` header. The temporary key authorizes the local API across collections. Every retrieval uses the requested collection UUID, and evidence from another collection is ineligible. Swagger documents the route in development.

```json
{
  "collectionId": "<collection-uuid>",
  "provider": "groq",
  "question": "When does the library open?",
  "topK": 8,
  "minSimilarity": 0.6
}
```

Use a server-configured Gemini or Groq generation model and an active P05 embedding model for the collection. Questions are limited to 2,000 characters. `topK` defaults to eight and is capped at 20. `minSimilarity` is optional and can raise the floor. The strongest of the collection, model and request thresholds applies. Cosine similarity is a ranking score and is unsuitable as a calibrated probability.

## Retrieval, context and citations

P05 runs exact cosine retrieval in PostgreSQL. Completed documents must have current, compatible vectors for all chunks. Ranked excerpts are deduplicated, overlapping passages from the same document are reduced to an uncovered range, and lower-ranked entries are omitted when the budget runs out. The API retains source IDs and metadata for the exact spans included. P04 currently stores character offsets and no PDF page provenance. The API emits a page number only if retrieval supplies one.

The default `RAG_CONTEXT_TOKENS` is 3,000. Context admission estimates a token per UTF-8 byte, including serialized metadata, and checks the full request against the generation model's configured context window. That check counts instructions, question, response schema and framing and reserves 512 output tokens. Gemini additionally uses its CountTokens endpoint when supported and rechecks the reservation. Groq and unsupported Gemini count requests use the conservative estimate. The response labels the input count as estimated or provider-counted. Generation usage is a separate provider-reported field. [Gemini CountTokens](https://ai.google.dev/api/tokens)

The LLM sees trusted instructions in the system message and untrusted question and excerpts in a separate JSON user message. It produces claims with source IDs and verbatim evidence quotes. The API checks every ID and quote against the exact supplied excerpts, resolves citation metadata from database records and checks source eligibility before and after generation. The answer contains server-rendered citation markers. Citations provide traceability to text. They cannot establish whether a quote entails the generated claim. Prompt separation, citation checks and rejection of verbatim system-instruction echoes reduce exposure to prompt injection. They cannot rule out misleading paraphrases or claims that misuse valid evidence. The endpoint does not execute document instructions or provide tools to the model.

A successful response has `status`, `answer`, `citations`, `retrieval`, `generation` and `reason`. Empty or irrelevant retrieval and over-budget context return `insufficient_evidence` without generation. The model can also abstain when evidence is insufficient or conflicting. Fabricated citations and malformed answers return 502. A missing active model or changed evidence returns 409. Unavailable provider configuration returns 503 and a deadline returns 504.

## Limits and configuration

`RAG_MODEL_THRESHOLDS` is a JSON list of `{provider,name,version,threshold}` rules keyed by registered embedding model identity. The default list is empty. `RAG_TIMEOUT_MS` defaults to 60,000 and can be shortened. The shared generation service also respects its existing provider timeout, concurrency and outbound-attempt budgets. Gemini token counting and generation retries consume the same P03 outbound budget as plain generation. RAG admits up to two concurrent requests, five per rolling minute and 50 per rolling 24 hours, including abstentions and errors after admission. Limits are in memory and reset on restart. Client disconnects and overall deadlines abort upstream fetches. An already-running database operation may need to settle and keeps its slot until it does. There is no automatic provider fallback.

## Verification

```sh
npm run typecheck
npm run lint
npm run build
npm run test:rag -w @aka/api
```

Set `P06_TEST_DATABASE_URL` to a dedicated PostgreSQL test database with P02–P05 migrations applied, then run `npm run test:rag:db -w @aka/api`. The suite uses labeled synthetic vectors, real pgvector and mocked providers. It reports retrieval and post-retrieval orchestration separately, with HTTP overhead in the latter. These fixture tests measure neither production latency nor real model grounding accuracy.

Live end-to-end RAG verification remains blocked without authorized embedding and generation credentials and confirmed free or approved access. When verification is complete, stop the API and Vite and run `docker compose stop` to retain PostgreSQL data.
