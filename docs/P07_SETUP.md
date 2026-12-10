# P07 keyword and hybrid retrieval

Use Node.js 24 and the existing [P02 database setup](P02_SETUP.md), [P04 ingestion setup](P04_SETUP.md), [P05 embedding index](P05_SETUP.md) and [P06 RAG setup](P06_SETUP.md). The P02 laptop resource-enforcement check and live P03–P06 provider checks remain open. PDF ingestion still requires Poppler and `prlimit`. P07 uses the existing npm dependencies.

```sh
docker compose up -d --wait
npm run db:migrate
npm run typecheck
npm run lint
npm run build
npm run test:retrieval -w @aka/api
```

The migration creates `document_chunks_simple_fts_idx` using GIN on `to_tsvector('pg_catalog.simple', content)`. It indexes existing rows in place. PostgreSQL maintains the expression index on insert, update and delete. The index build can block writes during migration. This index is managed by SQL and requires no new Prisma client field.

## Retrieval and RAG

Send an authenticated `POST /api/retrieval/search` with `X-API-Key`. This example searches for an identifier.

```json
{"collectionId":"<uuid>","query":"KB-42","mode":"hybrid","topK":5}
```

The default mode is `vector`. `keyword` searches completed documents from the requested collection without embedding credentials or an active model. `hybrid` uses both paths and fuses their ranks. Vector candidates still require current vectors and the active embedding model for fully indexed documents. A completed chunk can be returned as keyword evidence while its vector is stale or pending. `minSimilarity` applies only to vector candidates. The existing semantic search route retains its API and response shape.

Search accepts up to 2,000 characters and defaults to 20 results with a hard maximum of 40. Each method defaults to a shortlist of 20. The response identifies the requested and actual modes, per-method candidate counts, whether reranking ran, and any degradation reason. An empty successful method reports zero candidates. An unavailable or unused method reports a null candidate count. If enabled, keyword fallback applies only when the vector model or provider is unavailable. It preserves errors for missing collections, stale active models and malformed provider vectors.

The same optional `mode` and `rerank` fields apply to `POST /api/rag/ask`. RAG retains its default eight results, maximum 20, shared generation limits, token budgets, citation checks and no-evidence abstention. It rechecks keyword evidence against completed documents and exact chunk hashes, and rechecks vector evidence against the active model. Keyword-only RAG still needs generation credentials when eligible evidence exists.

## Ranking and configuration

Keyword search binds text as a parameter to `websearch_to_tsquery` and uses `ts_rank_cd`. It returns no hits for punctuation-only and purely negative queries. The `simple` dictionary lowercases lexemes without stemming or translation. Malayalam and other languages are searchable when PostgreSQL's tokenizer produces matching lexemes. Inflections, compound words, whitespace, punctuation and Unicode normalization can affect matches. Identifiers such as `KB-42` can be retrieved, but PostgreSQL may split punctuation-bearing identifiers into multiple lexemes. They are unsuitable as a substitute for a structured exact-ID field.

RRF sums `weight / (k + rank)` by stable collection, document and chunk identity. It merges candidates from the same chunk, drops incompatible snapshots and removes identical or substantially overlapping matches. Raw cosine and keyword scores stay separate with their original ranks. The fused score expresses rank agreement and is unsuitable as a probability. Ties resolve by best original rank, document ID and chunk position.

| Server variable | Default and valid range |
| --- | --- |
| `RETRIEVAL_CANDIDATES` | 20, integers 1–20 |
| `RETRIEVAL_RRF_K` | 60, integers 1–200 |
| `RETRIEVAL_VECTOR_WEIGHT`, `RETRIEVAL_KEYWORD_WEIGHT` | 1 each, 0.1–10 |
| `RETRIEVAL_ALLOW_KEYWORD_FALLBACK` | false |
| `RETRIEVAL_RERANK_ENABLED` | false |
| `RETRIEVAL_RERANK_MAX_FRACTION` | 0.1, 0–0.25 |

Reranking requires server enablement and a hybrid request with `"rerank":true`. It applies a bounded bonus for exact identifiers, phrases, distinct-term coverage and document diversity. Repeating a term cannot increase coverage. The bonus is reported separately from RRF. These heuristics are deterministic and require no model or external API.

## Evaluation

Set `P07_TEST_DATABASE_URL` to a dedicated PostgreSQL database with all migrations deployed. Run `npm run test:retrieval:db -w @aka/api`. The fixture suite uses actual pgvector and PostgreSQL keyword queries with assigned synthetic vectors. The evaluation labels include keyword, semantic, identifier, ambiguous and no-answer queries. Recall@5 and MRR@5 are macro averages over the four queries with relevance labels. The no-answer query is checked separately. The latency run records 15 in-process retrieval calls per mode after five warm-up calls, over seven chunks. It excludes HTTP and real provider latency.

| Mode | Recall@5 | MRR@5 | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| Vector | 1.000 | 0.875 | 13.2 ms | 17.8 ms |
| Keyword | 0.750 | 0.750 | 3.2 ms | 4.4 ms |
| Hybrid | 1.000 | 1.000 | 15.6 ms | 60.5 ms |
| Hybrid with reranking | 1.000 | 1.000 | 13.9 ms | 29.3 ms |

Every mode returned zero hits for the no-answer fixture. Reranking did not change Recall@5 or MRR@5 on this dataset, so it stays disabled by default. The latency samples characterize this cloud test run, including transient scheduling and database overhead.

On 2,049 chunks, the selective scoped `EXPLAIN ANALYZE` used a Bitmap Index Scan on `document_chunks_simple_fts_idx` after refreshing table statistics and flushing the fixture index's pending list. Execution took 0.199 ms and returned one row. Before refreshing statistics the same fixture used scoped B-tree lookups. The upgrade check also found a chunk created before the P07 migration.

Live embedding, semantic accuracy and end-to-end provider evaluation remain blocked without authorized credentials. Stop the API and Vite, then run `docker compose stop` to preserve the database volume.
