# P04 document ingestion

Use Node.js 24 and the [P02 database setup](P02_SETUP.md). Start PostgreSQL before deploying the additive P04 migration. Keep the existing collection API key server-side. PDF extraction uses Linux Poppler and `prlimit`. On Debian or Ubuntu, including WSL, the packages are `poppler-utils` and `util-linux`. Install them on the API host and confirm `pdfinfo`, `pdftotext` and `prlimit` are on its PATH.

```sh
npm ci
docker compose up -d --wait
npm run db:generate
npm run db:migrate
npm run typecheck
npm run lint
npm run build
npm run test:ingestion -w @aka/api
npm run test:llm -w @aka/api
```

For the database integration tests, provision a dedicated empty PostgreSQL test database. Set its URL as `DATABASE_URL` while running `npm run db:migrate`, then pass that URL as `P04_TEST_DATABASE_URL` to `npm run test:ingestion:db -w @aka/api`. The tests create and delete their own fixtures and require Poppler. Never point the test runner at a working database.

## Upload and status

Start the API with `npm run dev:api`. All document paths are relative to `/api/collections/{collectionId}/documents` and require the existing `X-API-Key` header. The key authorizes all local collections. Each document lookup and mutation requires the matching collection UUID.

| Method | Path | Success |
| --- | --- | --- |
| POST | Base path | 202 with queued document metadata. Send one multipart field named `file`. |
| GET | Base path | 200 with metadata for up to 50 documents by default. Use `limit` (1–100) and `offset` (0–10,000). |
| GET | `/{documentId}` | 200 with metadata, job status, attempts, error code and chunk count. |
| POST | `/{documentId}/retry` | 202 when a failed job still has an attempt available. |
| DELETE | `/{documentId}` | 204 after deleting the document, stored bytes, job and chunks. |

Uploads accept PDF, UTF-8 TXT and UTF-8 Markdown up to 5 MiB. PDF files must have a supported signature, contain at most 100 pages and produce selectable text. Encrypted files and empty or unreadable output fail processing. TXT and Markdown are treated as plain text. The worker normalizes line endings and enforces 250,000 Unicode characters. Chunks use 1,200 characters with 200-character overlap. Duplicate file bytes in the same collection return 409, even across simultaneous uploads. Active processing blocks deletion with 409. Responses omit upload bytes and extracted text.

## Processing and recovery

PostgreSQL stores the upload and its job in one transaction. One worker claims jobs across API processes using an advisory transaction lock and a row lock. Each claim receives a 75-second lease and a unique token. Extraction has a 60-second deadline. Poppler subprocesses use a 256 MiB address-space ceiling and a CPU limit. The TXT/Markdown worker runs with a 32 MiB V8 old-space cap and Node filesystem permissions. The API passes only worker input and a minimal environment.

Jobs move through `QUEUED`, `RUNNING`, `SUCCEEDED` or `FAILED`. A restarted worker recovers expired leases and fences stale writes. There are at most two total attempts per document, including manual retries. Transient worker failures requeue once when eligible. A deterministic failure can be manually retried once if an attempt remains.

Measure API or worker RSS with `ps` and database memory with `docker compose stats --no-stream` when Docker has cgroup support. Stop the API and React with Ctrl+C and use `docker compose stop` to retain the database volume. P03 live Gemini and Groq verification remains pending authorized credentials and access.
