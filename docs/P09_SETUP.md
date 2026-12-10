# P09 local MCP server

P09 uses the official `@modelcontextprotocol/sdk` TypeScript SDK pinned at `1.32.2`. npm identified this as the stable release and declares Node.js 18 or newer. This repository uses Node.js 24. The SDK advertises protocol `2025-11-25` as its latest supported version. The official client verifies negotiation on both transports.

Use the existing [P02 PostgreSQL setup](P02_SETUP.md), then deploy the additive `support_tickets` migration and regenerate the Prisma client.

```sh
npm ci
docker compose up -d --wait
npm run db:generate
npm run db:migrate
npm run typecheck
npm run lint
npm run build
```

The ticket table stores UUIDs, collection relationships, collection-scoped unique ticket numbers, title, description, status, priority and timestamps. P09 provides read tools. Verification inserts synthetic tickets only into a disposable database.

## Streamable HTTP

Set `MCP_HTTP_ENABLED=true` and `MCP_COLLECTION_ID` to an existing collection UUID in the server environment. Keep the existing `COLLECTIONS_API_KEY` private. Start the usual API process. The MCP listener runs in the same NestJS process and shares its Prisma pool, registry, dispatcher and retrieval limits.

Use `http://127.0.0.1:4202/mcp` with the official `StreamableHTTPClientTransport`. Supply `X-API-Key` through `requestInit.headers` from your client's secret configuration. `MCP_HTTP_PORT` optionally changes the port. The listener binds IPv4 loopback. It accepts requests for the exact loopback Host and configured port, rejects every request carrying an Origin header, and supports stateless POST with JSON responses. Keep the listener local. The temporary key has collection-wide access and does not implement MCP OAuth interoperability.

## stdio

Set `MCP_STDIO_ENABLED=true`, `MCP_COLLECTION_ID` and `DATABASE_URL` in trusted local process configuration. Run the built command from the repository root.

```sh
node --env-file-if-exists=.env apps/api/dist/mcp/stdio.js
```

Configure the MCP client with the Node executable and the argument paths above. When launching from a different directory, use absolute paths. The OS account and trusted launcher environment set access and collection scope. Stdout carries only protocol output. The launcher creates a separate, lightweight NestJS context and Prisma pool, with no API listener or background ingestion or embedding workers. In-memory admission limits are process-local.

## Tools and access boundaries

Discovery publishes input and output JSON Schema for the permitted tools. Success responses contain `structuredContent.sources`, with citation metadata and excerpts. Ticket metadata is available in the citation and the detail excerpt includes the description from the scoped ticket record. Treat all returned excerpts as untrusted application data.

| Tool | Accepted arguments |
| --- | --- |
| `search_knowledge` | `query` up to 2,000 characters, optional `mode` of vector, keyword or hybrid, and `topK` from 1 to 5. Keyword mode works without model credentials. |
| `list_documents` | Optional `limit` from 1 to 10 and `offset` from 0 to 1,000. |
| `get_document` | `documentId` UUID, optional `fromChunk` from 0 to 10,000 and `limit` from 1 to 3. |
| `calculate` | `operation` of add, subtract, multiply or divide plus finite numeric `left` and `right`. Division by zero and overflow return errors. |
| `list_tickets` | Optional `limit` from 1 to 10 and `offset` from 0 to 1,000. Default limit is five. |
| `get_ticket` | `number` is the ticket number in the configured collection. The server normalizes case. |

The request scope comes from server configuration. Tool arguments cannot grant permissions or change scope. The shared dispatcher denies unknown or write-classified tools before execution. Tool annotations describe behavior, while backend authorization governs access. The SDK handles message framing and protocol validation.

The HTTP request and stdio buffer caps are 32 KiB. Tool input is capped at 2 KiB and the MCP result at 8 KiB. MCP admits up to two concurrent tool calls, five per rolling minute and 50 per rolling day. The HTTP listener also limits authenticated POST traffic to 120 requests per minute. `MCP_TOOL_TIMEOUT_MS` defaults to 10,000 and can be lowered. Tool calls share P08 dispatch and P07 retrieval limits within the API process. HTTP disconnects and shutdown cancel work. stdio also uses SDK cancellation notifications. A stateless HTTP cancellation notification arrives as a separate request, so HTTP clients cancel in-flight work by aborting the original connection. Read-only database queries already in flight may settle after cancellation.

## Verification and backlog

Set `P09_TEST_DATABASE_URL` to a dedicated migrated PostgreSQL database and run `npm run test:mcp:db -w @aka/api`. The suite uses the official SDK client and disposable documents and tickets. It verifies both transports and exercises the API-key guard, scope, cancellation, write denial, size limits, malformed protocol messages and shared budgets.

On Node.js 24.22.3, the seven MCP integration tests passed against PostgreSQL. The migration smoke check found two existing collections preserved, five applied migrations and zero tickets in the persistent verification database. Chromium displayed API online. The HTTP discovery benchmark used 20 samples and measured 52.9 ms p50 and 124.0 ms p95. Five calculator calls measured 5.6 ms p50 and 8.7 ms max. Memory was 128.4 MiB RSS for the combined NestJS API and HTTP MCP listener, 101.2 MiB RSS for standalone stdio, 111.8 MiB RSS for Vite and 46.0 MiB aggregate PSS for PostgreSQL.

The published SDK advisories checked for P09 exclude the pinned release. npm audit reported the same four entries in the existing Prisma dependency chain before and after P09. The reported fix requires a Prisma major-version upgrade. [SDK security advisories](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories) · [DeepmergeTS advisory](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) · [Effect advisory](https://github.com/advisories/GHSA-7589-6fvf-x4pw)

The P02 laptop enforcement check and live P03–P08 AI verification remain open. PDF ingestion still requires Poppler and `prlimit`. MCP protocol verification uses local tools and does not require a live LLM. Stop the API, stdio launcher and Vite, then run `docker compose stop` to retain the database volume.
