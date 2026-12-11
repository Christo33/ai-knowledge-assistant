# P13 local human approval

P13 follows the [Real-world Implementation Policy](MASTER_PLAN.md#permanent-real-world-implementation-policy). It adds a verification-only PostgreSQL ticket create/update path. Explicit proposals use LangGraph `interrupt()` and `Command({ resume })` from the installed LangGraph 1.7.8 and reuse the official P12 PostgreSQL saver and its two-connection pool. The existing graph and native agent remain read-only. Explicit proposals are selected by the caller.

## Activation and transport

Production write activation remains disabled. The service defaults to no approval listener. For an isolated local verification deployment, apply migrations, generate Prisma, and start with `NODE_ENV=verification`, `MEMORY_ENABLED=true` and `P13_LOCAL_WRITES_ENABLED=true`. Provision the following through the local process secret store:

P14 and later additionally require `AUTH_LEGACY_LOCAL_VERIFICATION=true` for this explicitly isolated compatibility profile. Keep it disabled in authenticated deployments. [P14 authentication](P14_SETUP.md)

- `P13_SOCKET_DIR` is an absolute, canonical, UID-owned 0700 directory with trusted ancestors. The service listens only on its `p13.sock` Unix domain socket, mode 0600. No write route is registered on the TCP Nest API, MCP or any public interface. Never configure a proxy, public route or shared socket mount to this transport. After a crash, remove a stale socket only after verifying its previous process is dead.
- `P13_PRINCIPAL_ID` is the administrator-assigned UUID for this local verification principal. `P13_COLLECTION_ID` is its single approved collection. `P13_SESSION_SHA256` is the lowercase SHA-256 of that collection's separately issued, unexpired P12 session bearer token. Reprovision the principal to use a different session. `P13_WRITE_KEY` is a separate cryptographically random 32-byte secret encoded as 64 lowercase hexadecimal characters.
- Requests require the existing `X-API-Key`, the bound `X-Memory-Session` token and the independent `X-Verification-Write-Key`. The listener requires the actual Unix transport and rejects forwarding headers and browser Origin requests. Credentials are unavailable through listing or audit APIs. Use an owner-only header file or a protected local client to avoid credential values in terminal history or process arguments.

This activation is for local verification. It establishes no general production write capability, per-person identity or RBAC. P14 must replace the temporary principal with authenticated users and explicit collection-scoped write and approval roles, migrate ownership deliberately, and remove the temporary verification credential path before any production enablement.

## Local API

Send Unix HTTP requests under `/conversations/<conversation>/approvals`. The conversation must belong to the bound session. For example, use `curl --unix-socket "$P13_SOCKET_DIR/p13.sock" --header @headers.private http://localhost/conversations/<conversation>/approvals` with a locally protected header file.

| Request | Body and effect |
| --- | --- |
| `POST /conversations/:id/approvals` | Submit `{"idempotencyKey":"<uuid>","proposal":{"tool":"create_ticket","arguments":{"title":"Local verification","description":"Disposable fixture","priority":"NORMAL"}}}`. Returns the exact binding for human inspection after the interrupt is durable. |
| `GET /conversations/:id/approvals?offset=0` or `GET /conversations/:id/approvals/:approval` | List up to 20 scoped records or read one exact proposal. |
| `POST .../:approval/approve`, `/reject`, or `/revoke` | Supply `{}` to record the explicit decision. Revocation applies before a conflicting business operation commits and never reverses a committed ticket. |
| `POST .../:approval/resume` | Supply `{}` to advance the real graph. This separate request consumes a valid approval or closes the workflow with its recorded negative decision. |
| `GET /conversations/:id/tickets/:ticket` | Read the ticket version and metadata for a subsequent proposal. |

`update_ticket` accepts the scoped `ticketId`, exact current `version`, and at least one of title, description, priority and status. Status transitions are `OPEN → IN_PROGRESS → RESOLVED → CLOSED`, with `RESOLVED → IN_PROGRESS` for rework. No ticket deletion or external writes exist. The registry distinguishes read, compute, approved external read, write and unsupported actions. Only the dedicated approval graph has the write implementation. MCP annotations grant no authority.

## Persistence and transactions

Proposals expire after 10 minutes. At most five pending or approved proposals fit per session. The payload limit is 8 KiB, with a conservative canonical sizing margin for the database representation. Title and description are capped at 200 and 4,000 characters. PostgreSQL keeps the immutable proposal binding, including its tool schema version, exact argument hash and target ticket version. New arguments require a new proposal and explicit decision. The graph checkpoint carries only an approval ID and status. The execution, thread and approval IDs are generated server-side.

The official interrupt persists and releases the worker and PostgreSQL connections until an explicit decision. The graph shares the application's two active workflow slots. Work has a bounded 12-second graph signal and a five-second business transaction. Waiting does not consume active time or a slot. At most six graph attempts and 12 checkpoint reservations per proposal are sustained across restarts. The approval and P12 deletion services share a conversation advisory lock. A race that loses the lock gets a conflict and may retry.

Immediately before the business effect, the transaction locks the session and approval rows, revalidates ownership, time, record version, schema and immutable argument hash, then commits the ticket, approval consumption, durable receipt and audit record together. Updates use optimistic version checks. New ticket numbers have random identifiers and a database collection-scoped unique constraint. A rollback leaves the approval available for a bounded authorized retry. An already committed ticket is reconciled from the stored receipt even if graph progress was lost. This is a local transactional at-most-once business effect. It does not give distributed exactly-once execution guarantees.

The append-only application audit contains identifiers, operation names, trusted principal and timestamps, and sanitized outcomes. It contains no credentials or ticket descriptions and is not tamper-proof. The local verification listener sweeps expiry and audit retention in bounded hourly batches. Audit records are held for 30 days and survive memory deletion. Memory deletion hides the conversation, revokes pending work, and removes associated SDK checkpoint records. Audit rows are retained after the conversation is removed. The global allocation limits are 128 retained proposals and an audit admission threshold of 4,096 retained events. The existing conversation TTL bounds checkpoint retention. Backups and WAL require their own retention schedule.

## Verification and backlog

Use a dedicated migrated database with `P13_TEST_DATABASE_URL=... npm run test:approval:db -w @aka/api`. The integration test provisions random ephemeral credentials, uses a real Unix socket and PostgreSQL, and exercises the official interrupt across an actual process restart. Test-only PostgreSQL triggers and process controls create rollback and crash windows. Their fixtures are confined to disposable collections and are removed with the disposable database.

The P11-V external activation blockers, history-assisted generation, persistent external recovery, semantic memory, generated summaries and LLM-selected graph actions remain open. Full user authentication and RBAC remain pending P14. Retain Poppler, `prlimit`, earlier deployment backlog and the three Prisma findings associated with `GHSA-ggr8-5vv4-36mx`.

On Node.js 24, the P13 integration test and 42 focused P08–P12 regressions passed. Prisma generation, TypeScript, lint and production builds passed. Seven migrations applied, both persistent collections remained available, and the persistent database contained no tickets or approval fixtures. The local React/API health and CORS smoke passed. No dependency changed and the advisory report contained the same three Prisma entries.

A pending interrupt survived process restart. The approved create produced one PostgreSQL ticket and a separate approved update advanced its version from zero to one. Rejection, revocation, expiry, tampering and stale targets produced no additional ticket changes. A forced transaction error rolled back the tentative ticket. Killing the API before commit left the approval available for recovery. Killing it after commit and before checkpoint advancement reconciled the stored receipt without a duplicate. Concurrent resume, revocation and deletion lost to the active execution lock. Deleting conversation memory revoked its remaining pending approval and preserved audit evidence.

P13 measured 149.2 MiB API RSS before and 155.6 MiB after approval workloads. P12's 157.4 MiB came from a different workload. Vite used 99.3 MiB RSS and PostgreSQL 43.5 MiB aggregate PSS. Local Unix HTTP latencies were 179.0 ms proposal, 89.1 ms approval decision, 175.6 ms resume including the write transaction, 283.7 ms pre-commit recovery, and 208.0 ms post-commit reconciliation, each with one sample. The execution figure includes graph and checkpoint overhead. No paid or live external provider calls were made.
