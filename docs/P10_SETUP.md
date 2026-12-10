# P10 approved MCP clients and web research

P10 reuses the official MCP SDK 1.32.2 and P08 permission checks, tool registry, dispatcher and execution limits. The client supports Streamable HTTP and trusted local stdio. It starts connections lazily, negotiates the protocol, caches discovery for up to 60 seconds or until a tool-list change and closes idle connections and stdio subprocesses. P09's inbound server remains separately configured, local and read-only. No migration is required.

## Approved MCP servers

Set `MCP_CLIENT_ENABLED=true` and supply a JSON array in `MCP_CLIENT_SERVERS_JSON` through trusted server configuration. Each entry has a unique server ID and a collection UUID. Each tool has a local description, explicit `read` approval and an optional `idempotent` flag. Only operations reviewed as safe to repeat should use that flag. Remote annotations never grant access.

Example local development entry, using the same collection as the target P09 server:

```json
[
  {
    "id": "local",
    "collectionId": "bcb97f21-394b-4ee8-be10-bdfdee3dc829",
    "transport": "http",
    "url": "http://127.0.0.1:4202/mcp",
    "localDevelopment": true,
    "apiKeyEnv": "COLLECTIONS_API_KEY",
    "tools": [
      {
        "name": "calculate",
        "description": "Run approved calculator arithmetic",
        "access": "read",
        "idempotent": true
      }
    ]
  }
]
```

The API-key variable supplies an `X-API-Key` header for the configured destination. External targets require HTTPS with certificate verification. DNS answers are checked before connecting directly to a vetted IP while retaining the configured Host and TLS server identity. Mixed public/private answers, reserved addresses, IPv4-mapped IPv6, redirects, embedded credentials and URL query strings are rejected. The development exception permits literal IPv4 loopback on explicit local entries. No public exposure or permissive CORS is added.

For stdio, set `transport` to `stdio` and supply an absolute `command`, `args` and an optional `env` list of administrator-selected environment variable names. For a P09 server, supply the absolute Node executable and absolute path to `apps/api/dist/mcp/stdio.js`, with the required `DATABASE_URL`, `MCP_COLLECTION_ID` and `MCP_STDIO_ENABLED` configured for the child. The SDK launches the executable directly. Treat local executables and their environment as trusted code.

The client accepts three server entries and keeps up to two live connections, with one in-flight operation per server. Connection and discovery share a five-second budget. Tools have a ten-second deadline; idle connections expire after 60 seconds. Discovery accepts up to 30 reported tools per connection, validates bounded schemas from a deliberately restricted JSON Schema subset, and returns only the local approved names and descriptions. Session or transient transport failure triggers at most one reconnect and safe retry. Calls require the explicit idempotent flag for retry.

### API

- `POST /api/agent/mcp/tools` accepts `collectionId` and the configured `server` ID. It requires the collection API key and returns the approved, discovered namespaced tool names and descriptions.
- `POST /api/agent/run` preserves its existing inputs. Optional `remoteTool` accepts `{ "name": "mcp_local_calculate", "arguments": { "operation": "add", "left": 7, "right": 5 } }`. This field explicitly approves the exact outbound arguments. The model has only an empty argument schema for this tool. Only flat JSON scalar arguments are supported.
- `POST /api/agent/run` also accepts optional `webResearchQuery`, the exact text the caller approves for external search. Send public text in the approval fields. The provider receives the approved query or arguments from the corresponding field. The question, conversation, locally retrieved data and tool results are never substituted into outbound inputs.

A tool whose arguments or returned collection metadata violate the bound scope is rejected. Configure upstream collection permissions independently. The current API key grants collection-wide access and provides neither individual identities nor full MCP OAuth interoperability. In-memory rates reset on restart and are process-local.

## Web research

Set `WEB_RESEARCH_PROVIDER=tavily` and provide `TAVILY_API_KEY` server-side. With no valid configuration the tool returns `research_unavailable`. The adapter uses basic search on the fixed Tavily endpoint, bearer authentication, a 500-character query limit, up to five results, a 15-second deadline and at most one bounded transient retry. The provider budget counts every attempt, with five per minute and 25 per day. The adapter does not request full pages or generated answers.

Tavily's official SDK confirms the search endpoint and bearer API and advertises up to 1,000 free monthly personal credits. The account's actual tier, quota and pricing were unverified. The pricing site was blocked in the verification environment. Confirm authorized access before enabling a live key. [Official Tavily SDK](https://github.com/tavily-ai/tavily-python) · [Credits and pricing](https://docs.tavily.com/documentation/api-credits)

External web citations carry a normalized HTTP(S) URL, title, provider, retrieval timestamp and an optional provider-supplied publication date. Remote MCP citations identify the configured server and tool. Internal citations retain their existing types. The final answer validator resolves request-scoped IDs to the supplied snippets and checks the quoted evidence. A valid citation confirms provenance and quote matching. It cannot establish factual accuracy or full-page verification. Search snippets and remote tool output are untrusted content.

## Prisma advisory triage

The baseline `npm audit --omit=dev` showed four high entries along `@aka/api → prisma@6.19.3 → @prisma/config@6.19.3`. The two package-level entries for Prisma and its config are propagated findings from the following advisories.

| Advisory | Component | Exposure and disposition |
| --- | --- | --- |
| GHSA-7589-6fvf-x4pw | `effect@3.21.0` | Regex denial of service through template-literal schema compilation. Pinned to fixed compatible `3.22.1` through npm override and a development pin to keep npm's workspace resolution reproducible. |
| GHSA-ggr8-5vv4-36mx | `deepmerge-ts@7.1.5` | Stack exhaustion when merging recursive objects. Fixed upstream in 8.x. Prisma config pins 7.x; npm proposes upgrading Prisma to 7.10.1. An unverified major override or Prisma major upgrade was out of scope. |

The repository uses this chain for its Prisma CLI and trusted config. The Nest request path uses the generated client and PostgreSQL adapter, with no identified route supplying arbitrary config graphs or template definitions to the affected functions. The unresolved deepmerge-ts advisory and its two parent entries still appear in the production audit dependency graph. No new audit findings appeared. Keep remediation open for a tested Prisma upgrade or compatible upstream backport.

## Verification and backlog

Run `npm run test:p10 -w @aka/api` after building. Run `npm run test:p10:db -w @aka/api` with `P10_TEST_DATABASE_URL` pointing to a disposable migrated PostgreSQL database. MCP tests use the actual P09 HTTP and stdio transports. The web and generation providers are mocked. No live research or AI provider calls are needed.

On Node.js 24.22.3, all eight P10 tests and 70 focused P01–P09 regression tests passed. TypeScript, lint, and production builds passed. Prisma 6.19.3 generation succeeded using the existing client engine and `PRISMA_CLIENT_FORCE_WASM=1` for the Cloud environment. All five migrations applied in the disposable database. Both persistent collections remained available. Vite served the configured React client and Nest returned a successful health response with matching CORS in the HTTP smoke check.

On loopback, five cold HTTP initializations measured 15.4 ms p50 and five discovery and validation samples measured 52.6 ms p50. Three warm calculator calls measured 5.5 ms p50. During integration, the API and in-process MCP client used 177.4 MiB RSS and the separate P09 stdio process used 102.1 MiB RSS. API idle RSS was 124.0 MiB, Vite used 106.5 MiB RSS and PostgreSQL used 38.9 MiB aggregate PSS. External HTTPS destination controls were tested locally. Live external MCP and live research were unverified.

P02 laptop resource enforcement and the P03–P09 live AI verification backlog remain open. Poppler and `prlimit` remain required for PDF ingestion. Stop verification processes and retain the PostgreSQL volume.
