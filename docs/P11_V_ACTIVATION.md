# P11-V activation record

Verification used Node.js 24.22.3 and the verified P11 baseline. The permanent [Real-world Implementation Policy](MASTER_PLAN.md#permanent-real-world-implementation-policy) governed activation. Application code, dependency pins and migrations required no changes.

## Preflight

The managed environment reported no bound secrets. The process, checkout environment file and local verification environment had no Gemini, Gemini embedding, Groq or Tavily credentials and no approved external MCP server configuration. Provider model, compatibility and pricing sites were unreachable from this workspace. The official SDK repositories were reachable and contained examples of generation, function calling and configurable embedding dimensions. Example model IDs and dimensions do not establish support on the project's adapters, account availability or eligible free usage. No model ID or vector dimension was approved or activated. [Google Gen AI SDK](https://github.com/googleapis/python-genai) · [Groq SDK](https://github.com/groq/groq-python) · [Tavily SDK](https://github.com/tavily-ai/tavily-python)

| Step | Status and observed results |
| --- | --- |
| V01 | **BLOCKED** — Gemini and Groq lacked authorized keys, verified model eligibility and confirmed free access. Live structured outputs, usage, provider errors and transport behavior remain unverified. |
| V02 | **LIVE VERIFIED — local** for keyword retrieval of the uploaded public document, with collection-scoped document access. **BLOCKED** for real vectors, dimensions, content hash persistence, semantic and hybrid retrieval, stale-vector verification with real embeddings and Recall or MRR. Gemini embedding credentials and approved access were unavailable. |
| V03 | **LIVE VERIFIED — local** for Markdown upload, extraction, chunk retrieval and source linkage. **BLOCKED** for generated RAG, actual embedding and generation paths, factual grounding and live abstention cases. Isolated citation validation passed. |
| V04 | **LIVE VERIFIED — local** for P09/P10 loopback HTTP and official SDK stdio. The workflow's MCP calculator returned 42. HTTP authentication, Host and Origin restrictions, and write denial passed. **BLOCKED** for Gemini/Groq native tool turns, Tavily and external HTTPS MCP because there were no eligible credentials or approved external server. Existing ticket-content verification was blocked by zero persistent tickets. The stdio test used disposable fixtures only. |
| V05 | **LIVE VERIFIED — local** for explicit keyword and MCP action workflows. The combined workflow was **partial**, with real keyword evidence and a document read alongside `research_unavailable`. Semantic routing returned blocked with zero LLM attempts. **BLOCKED** for live semantic routing, generated RAG, research and complete hosted workflows. **NOT IMPLEMENTED** for autonomous LLM selection of a graph action. P11 accepts an explicit action or MCP approval. P08's native model tool loop is a separate endpoint. |

The public test document was the pgvector README at commit `d31e0ef628862a75238006581597b2505cf203fd`, SHA-256 `10b1584ec3da6155245400020ca54618d90196de070c8b39af5fa417dcb91132`. The keyword query `IVFFlat` returned an excerpt containing the term and a citation matching the uploaded document ID. Retrieval evidence came from one public document. No semantic accuracy, grounding or RAG abstention metrics were measured. [Pinned pgvector README](https://github.com/pgvector/pgvector/blob/d31e0ef628862a75238006581597b2505cf203fd/README.md)

## Usage and integrity

| Integration | Actual outbound requests | Session cap |
| --- | ---: | ---: |
| Gemini generation | 0 | 12 |
| Gemini embeddings | 0 | 20 |
| Groq generation | 0 | 8 |
| Tavily | 0 | 5 |
| External HTTPS MCP | 0 | 3 |

No provider-reported token usage or latency was available. This session sent no billable requests or subscription changes. Account pricing and any account-wide charges were unverified.

Four local keyword workflow HTTP requests measured 69.1 ms median and 153.7 ms maximum. API RSS in the integration process was 136.5 MiB before graph compilation, 136.8 MiB just after, and 180.9 MiB after the mixed workflows. The separate React/API HTTP smoke measured 139.5 MiB API RSS, 98.8 MiB Vite RSS and 29.7 MiB PostgreSQL aggregate PSS. Six focused checks passed, including isolated RAG citation validation and graph budget and cancellation checks. A disposable database applied all five migrations. The persistent database retained two collections, zero documents and zero tickets. The three existing Prisma audit entries for `GHSA-ggr8-5vv4-36mx` and prior backlog remain open. No dependency changes or new audit were warranted. The verification DB and services were removed or stopped respectively, and the persistent PostgreSQL volume was retained.

## Reproduction

1. Follow [P11 local setup](P11_SETUP.md), use Node.js 24 and create a disposable PostgreSQL database. Run `npm run db:migrate` with its URL. Supply that URL through `P11_TEST_DATABASE_URL` for the workflow DB test and `P09_TEST_DATABASE_URL` for MCP tests. Keep AI and research credentials disabled for local checks.
2. In the disposable database create an isolated collection, upload the pinned Markdown through the existing collection documents endpoint, and wait for the ingestion job to succeed. Run `POST /api/workflows/run` with the authorized collection, `workflow: "knowledge"` and `question: "IVFFlat"`. Confirm keyword mode and compare the returned citation and excerpt to the uploaded source. To verify the combined result, supply the same question, a public `webResearchQuery` and the `get_document` action for that document. Research should be explicitly unavailable with the provider disabled. Run the P09 MCP suite for protocol checks.
3. Before any external activation, confirm the actual account and allowed free usage separately for each integration. Reuse the existing names in `.env.example`. Independently verify the exact model IDs, native tool support, supported output dimensions and relevant quota. Count every retry and nested request toward the session caps above. Keep write tools disabled and use an explicitly approved MCP target. Preserve the original collection data and stop local verification services when done.

The local baseline is ready for P12 development. External activation and end-to-end acceptance remain blocked. P12 was not started.
