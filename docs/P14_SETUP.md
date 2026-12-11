# P14 authenticated users and collection authorization

P14 uses PostgreSQL users, collection memberships, sessions, refresh token families, read-only MCP credentials and security events. It uses `@node-rs/argon2` 2.2.2 and `jsonwebtoken` 9.0.3 on Node.js 24. Password hashing uses Argon2id with 19 MiB, two iterations and parallelism one. The process accepts at most two concurrent native password operations. Passwords accept 15–128 Unicode code points, including spaces, without trimming. Emails are trimmed and lowercased before validation. Public registration, email verification, password reset delivery and MFA are unavailable.

## Bootstrap and configuration

Run Prisma generation and migration before starting the API. Set `AUTH_JWT_KEY` to an independently generated 32-byte key as 64 lowercase hexadecimal characters. Set `AUTH_JWT_ISSUER`, `AUTH_JWT_AUDIENCE` and the exact `AUTH_BROWSER_ORIGIN`. Leave `AUTH_LOOPBACK_INSECURE=false` outside explicit local HTTP development. Use a TLS ingress restricted to the application's private API deployment.

On the trusted host, run `node apps/api/dist/auth/admin.cli.js bootstrap` with an owner-only stdin stream containing `{"email":"<operator email>","password":"<operator passphrase>"}`. Use a protected local secret source and avoid credentials in command-line arguments or logs. This command creates one platform administrator only when there are zero users. It has no network endpoint. Provision ordinary users with the authenticated platform API. The bootstrap administrator has no automatic collection membership.

The API listens on loopback. The protected approval Unix listener remains disabled by default. Prior shared-key development fixtures require both `NODE_ENV=verification` and `AUTH_LEGACY_LOCAL_VERIFICATION=true` on the local process, with a direct loopback socket. Never proxy, publish or enable this compatibility profile in normal deployments. The P13 Unix socket additionally requires its separately provisioned key, collection and ownerless verification session. Authenticated user credentials do not grant access to that execution transport.

## Authentication API and session policy

| Route | Contract |
| --- | --- |
| `POST /api/auth/login` | Strict email/password body. Returns a bearer access token and session ID, with the opaque refresh token in the cookie. |
| `POST /api/auth/refresh` | Uses the refresh cookie. Rotates the credential in one PostgreSQL transaction and returns a replacement access token and cookie. |
| `GET /api/auth/me` | Current authenticated user and session. |
| `POST /api/auth/logout`, `POST /api/auth/logout-all`, `DELETE /api/auth/sessions/:id` | Revoke the current, all, or one owned session. |
| `POST /api/auth/change-password` | Strict `currentPassword` and `newPassword`. Requires the existing password and revokes all user sessions. |
| `POST /api/auth/users`, `POST /api/auth/users/:id/disable` | Platform-only user provisioning and disablement. Disablement revokes sessions and cannot orphan a collection's last active administrator. |

Keep access tokens in client memory. Send them in the `Authorization: Bearer` header. The refresh cookie is HttpOnly, SameSite Strict, scoped to `/api/auth`, and Secure in HTTPS configurations. Login, refresh and cookie logout require the configured Origin and a non-simple `X-Auth-CSRF: 1` header. CORS allows the exact configured origin with credentials. A first-party browser deployment must use the same site. The insecure cookie exception accepts only an explicit loopback HTTP origin with a direct loopback connection. Rate limiting uses the actual network peer and normalized account, ignoring forwarded IP claims. Limits are five attempts per account and 30 per peer per 15 minutes, with bounded in-process memory. Multiple API instances do not share counters.

JWTs are explicitly HS256 with signature, issuer, audience, subject, session ID and time checks. Access expires after ten minutes. The database checks current user and session state on protected calls. Opaque refresh credentials have 256 bits of randomness and only their digests are stored. Each user can have five active sessions, with seven days of inactivity and 30 days absolute lifetime. Session-row locks make each refresh single use. A second use of a consumed token durably revokes the entire session, even when the request returns 401. Browser clients should serialize refresh across tabs. Strict reuse detection can revoke a session after concurrent legitimate refresh attempts. The key configuration supports one active signing key. Replacing it invalidates old access JWTs and still permits refresh by valid sessions. If rotation follows suspected compromise, revoke affected database sessions as well.

## RBAC, ownership and legacy records

| Role | Collection permissions |
| --- | --- |
| Viewer | Read knowledge, search, RAG and scoped read tools. Manage own scoped memory and workflows. |
| Editor | Viewer access plus document management, embedding rebuild and ticket proposals. |
| Approver | Viewer access plus proposals and approval decisions for other users. |
| Collection Admin | Editor access plus collection settings, memberships, index management and read-only machine credentials. |
| Platform administrator | User provisioning, disablement, platform configuration and first-admin assignment. Private collection access still requires membership. |

Use `PUT /api/auth/collections/:collection/first-admin/:user` as platform administrator when a collection has no memberships. Use `GET /api/auth/collections/:collection/members` and `PUT /api/auth/collections/:collection/members/:user` with `{"role":"viewer"}` or `{"role":null}` as collection admin. Users cannot grant or change their own roles. Last active collection administrator protection and membership mutations are serialized. This grant model permits an existing collection admin to designate another admin for that collection. It does not confer platform administration.

Existing data remains in place. Authentication requires explicit collection membership. Memory requires the authenticated user and an owned P12 memory token. Sessions with unknown historical owners stay quarantined. A trusted local operator can run `node apps/api/dist/auth/admin.cli.js claim-memory` only after independently verifying ownership. Supply protected stdin JSON with the user and collection UUIDs, the original memory token, a freshly generated 256-bit replacement memory token, and `independentlyVerified:true`. The CLI checks existing membership and token possession, records an audit event, binds the old session to the user and invalidates the old token. It does not assign other conversations or revive legacy approvals. Disable the verification profile before claiming. The migration revokes old executable approval rows while preserving audit and receipts. Application rollback leaves the additive migration in place. A pre-P14 application does not understand real-user ownership and must remain offline for private memory. Never revert to broad API keys on that data.

With owned memory, an Editor, Approver or Admin can submit an immutable ticket proposal via `POST /api/memory/conversations/:id/ticket-proposals`. Approvers list or decide via `GET /api/collections/:collectionId/ticket-approvals` and `POST /api/collections/:collectionId/ticket-approvals/:approvalId/decision` with `{"decision":"approve"}`, `reject` or `revoke`. Approval rechecks both accounts, proposer session and current collection permissions. Self-approval is denied. Authenticated proposals run the real official checkpoint interrupt. Production execution is disabled in the HTTP API, the approval service and a database constraint. No role can bypass P13 or execute an authenticated proposal. The local P13 verification workflow continues to use its separate unclaimed verification principal.

Collection administrators can issue an opaque, 24-hour read-only token through `POST /api/auth/collections/:collection/mcp-credentials` and revoke it through the credential ID subroute. HTTP MCP reuses the transport's `X-API-Key` header for this scoped token and stdio accepts it from `MCP_SERVICE_TOKEN` in trusted local configuration. The server binds it to the configured collection and checks expiry and revocation. Machine tokens never grant REST user or approval authorization. Full MCP OAuth remains unavailable.

## Verification and remaining work

With a dedicated migrated database, run `P14_TEST_DATABASE_URL=... npm run test:auth:db -w @aka/api`. The P08–P13 regression suites require the explicit loopback verification profile and disposable databases. These tests use scoped fixture users, real PostgreSQL and real local MCP. No production accounts are auto-created. No live provider or paid calls are required.

P11-V external provider, retrieval and orchestration blockers remain open. History-assisted generation, persistent external recovery, semantic memory and generated summaries remain pending. Email recovery, MFA, multi-key rotation, distributed throttling, public deployment hardening and MCP OAuth remain pending. Poppler, `prlimit` and the inherited three Prisma advisory entries associated with `GHSA-ggr8-5vv4-36mx` remain in the backlog.

Nine P14 checks and 43 focused P08–P13 regressions passed. Prisma generation, TypeScript, lint, both production builds and all eight migrations passed. The migration upgraded the existing P13 database and initialized a disposable database. Both persistent collections retained their IDs. No user or ticket fixture was added to the persistent database.

Local verification covered real Argon2id login, JWT rejection cases, concurrent single-use refresh, durable reuse revocation, restart persistence, logout and disablement, role changes on unexpired JWTs, cross-user and cross-collection denials, workflow resume denial after membership loss, attested memory claim, and scoped MCP over HTTP and stdio. An authenticated ticket proposal used the real checkpoint interrupt and a separate approver. The database rejected an attempted transition into execution and the ticket count stayed zero. The isolated P13 write and crash-recovery regression still passed. Public HTTPS deployment was not exercised.

API RSS was 168.9 MiB before and 175.8 MiB after the authentication workload across a process restart. P13 measured 155.6 MiB under a different approval workload. Two simultaneous Argon2id operations took 63.2 and 69.8 ms, with sampled test-process RSS of 76.0 MiB before and 113.1 MiB peak. Mixed login requests took 31.2 ms median across 18 samples. One sample each measured 11.9 ms for an authorized collection read, 39.3 ms for an authenticated request after restart and 25.4 ms for refresh. Vite used 102.6 MiB RSS and PostgreSQL used 31.1 MiB aggregate PSS. The dependency audit found only the three inherited Prisma entries.
