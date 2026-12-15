# AI Knowledge Assistant 2027 — Master Plan V1.0

## Permanent Real-world Implementation Policy

This policy applies to P11 and all subsequent phases.

- Build operational integrations with official SDKs, real services, actual APIs and persistent databases where applicable.
- Use explicit **BLOCKED** or **NOT ACTIVATED** status when credentials, permissions or dependencies are missing. Keep live verification pending until authorized real execution succeeds.
- Keep mocks in isolated automated tests. Record mocked verification separately from live integration verification.
- Report only measured results, performance, accuracy, token usage and cost. Prohibit dummy integrations, placeholder handlers, fabricated results, hardcoded success states and simulated activation.
- Prefer free or low-cost services. Obtain explicit approval before any paid API call.

## Goal
A portfolio-grade enterprise knowledge and action assistant: grounded document answers, web research, support ticket tools, resumable agent workflows, approval gates and live progress. Apply for jobs alongside development.

## Stack and constraints
Node.js 24, TypeScript, NestJS, React/Vite/MUI, REST/Swagger, PostgreSQL/pgvector, Prisma, provider-independent LLM and embeddings, prompt templates, structured output, hybrid retrieval and reranking, MCP TypeScript SDK client/server, LangChain.js/LangGraph.js, persistent workflow state and memory, authentication/authorization, injection defenses, evaluation, token/cost tracking, OpenTelemetry, Jest/Playwright, Docker/Compose, GitHub Actions, Jenkins, Kubernetes/Helm, cloud deployment, WebSocket/Socket.IO, SSE, event-driven architecture, resource monitoring and graceful recovery.
8 GB RAM, 8 logical CPUs, Windows/WSL2: no local heavy LLM, no Redis or extra services without evidence. Run Jenkins and Kubernetes separately from normal development; measure actual memory and CPU. Configurable ports, start/stop/restart commands, bounded concurrency. Hostinger shared hosting is not assumed to support PostgreSQL, containers or WebSockets; choose compatible hosting later. Prefer low-cost providers; enforce budgets. Public repository: no credentials or private documents.

## Architecture
React -> NestJS -> LangGraph -> LLM/RAG/MCP tools -> PostgreSQL. REST for CRUD/auth, SSE for token streaming, Socket.IO for live workflow/upload/approval events; authenticated subscriptions, reconnect and state resync, HTTP fallback. MCP tools enforce authorization server-side. Writes require exact-argument approval and idempotency. Web search must not leak private content.

## Roadmap (26 phases, five steps each)
Each phase ends with focused verification and English/Malayalam learning notes. Essential security and tests start with the feature, not at the final hardening phase. No fabricated AI results.

| Phase | Five implementation steps |
|---|---|
| P01 Foundation | Inspect repository; configure workspace/Node/TS; scaffold NestJS/React; configure env/lint/format; verify build and health |
| P02 Database/API | PostgreSQL/pgvector; schema; Prisma migrations; DTO/REST; Swagger/connectivity |
| P03 LLM | Provider interface; real provider; prompt templates; structured output; timeout/retry/errors |
| P04 Ingestion | Secure upload; PDF/TXT/MD extraction; chunking; metadata/jobs; duplicate/failure handling |
| P05 Embeddings | Provider; store vectors; similarity search; filters/thresholds; retrieval tests |
| P06 RAG | Retrieval pipeline; context assembly; citations; abstention; answer tests |
| P07 Hybrid retrieval | Full-text; vector+keyword; rank fusion; reranking; quality/latency comparison |
| P08 Tool calling | Schemas; registry; dispatch; permission validation; bounded loops/errors |
| P09 MCP server | SDK; knowledge tools; ticket tools; transport/auth; discovery/execution tests |
| P10 MCP client/research | Lifecycle; discovery; web provider; source normalization; timeout/recovery |
| P11 LangGraph | Typed state; routing/planning; knowledge/research/action nodes; conditional edges; workflow tests |
| P12 Memory/state | Checkpoints; history; bounded memory; resume; isolation/deletion |
| P13 Human approval | Read/write classification; interrupt; approve/reject API; bind exact args; idempotency/audit |
| P14 Auth hardening | Authentication; JWT/refresh rotation; RBAC; ownership; access tests |
| P15 AI security | Injection defenses; untrusted outputs; allowlists; budgets/rate limits; adversarial tests |
| P16 Evaluation | Labeled dataset; Recall@K/MRR; groundedness/citations; tool safety; regression reports |
| P17 Observability | Structured logs; traces; token/cost; budgets; metrics API |
| P18 WebSocket | Authenticated gateway; event schemas; user-scoped rooms; reconnect/resync; integration tests |
| P19 SSE | Token streaming; cancellation; heartbeat/reconnect; fallback; stream tests |
| P20 React UI | Chat/citations; documents; workflow live view; approvals/tickets; monitoring/evals |
| P21 Resource optimization | Measure baseline; running modes; resource limits; configurable ports; lifecycle/recovery |
| P22 Tests/Docker | Unit/integration; E2E/security; Dockerfiles; Compose; reproducibility |
| P23 GitHub Actions | Install/build; tests; evaluation gate; image build; secrets/artifact checks |
| P24 Cloud/portfolio | Select host; deploy securely; smoke tests; README/demo; interview notes |
| P25 Jenkins | Isolated setup; Jenkinsfile; build/test; image pipeline; verify and stop |
| P26 Kubernetes/Helm | Lightweight cluster; deployments/services; config/secrets/ingress; Helm/rollout; recovery tests and cleanup |

## Acceptance
Working releases after LLM, RAG, MCP, agent workflows and deployment. Evaluation targets (not measured): Recall@5 >=85%, citation correctness >=90%, grounded answers >=90%, correct tool selection >=95%, zero unauthorized or unapproved writes in test suite. No phase marked complete without evidence. Deployment and provider pricing pending verification.

## Status
Initial commit 7230b1b contains README and .gitignore only. P01 step 001 inspected. Other implementation steps pending. Work on development branch before merging.

## P11-V verification milestone

P11-V is a verification and activation gate outside the original 130 implementation steps. Local PostgreSQL ingestion, keyword retrieval, read-only MCP and explicit LangGraph workflows were verified. External activation remains blocked by missing authorized credentials and unconfirmed account-specific free usage. The local graph and database baseline can support P12 development. Full external acceptance remains open. [P11-V activation record](P11_V_ACTIVATION.md)

## P12 implementation and verification

PostgreSQL-backed conversation history and LangGraph checkpoints are live verified locally. An authorized restart test resumed a keyword workflow after process termination, preserved its execution budget and retrieved the original history. Isolation, retention and interrupted deletion passed against disposable PostgreSQL data. Persistent execution currently supports explicit local read-only operations. Persistent external calls and history-assisted generation remain unimplemented. No provider activation or P13 approval work took place. [P12 setup and verification](P12_SETUP.md)

## P13 implementation and verification

Verification-only PostgreSQL ticket creation and optimistic updates are live verified with an explicit Unix-socket principal and official LangGraph approval checkpoints. Rejection, expiry, revocation, argument binding, transactional rollback and both process-crash recovery windows passed in disposable PostgreSQL collections. Production write activation remains disabled. P14 user authentication and RBAC are still required. [P13 setup and verification](P13_SETUP.md)

## P14 implementation and verification

PostgreSQL authentication, rotating sessions, collection RBAC, user-owned memory, scoped read-only MCP and distinct proposer/approver identities are live verified locally. The legacy shared key is disabled by default, unresolved ownership remains quarantined and executable legacy approvals were invalidated by migration. Production writes remain disabled. External activation, email recovery, MFA, MCP OAuth and public HTTPS deployment verification remain open. [P14 setup and verification](P14_SETUP.md)

## P15 implementation and verification

Local security boundaries and durable PostgreSQL AI quotas are live verified. Adversarial input and document text could not authorize actions. Concurrent quota enforcement, restart persistence, scoped outbound denial and reservation recovery passed against disposable PostgreSQL data. Hosted model resistance and provider verification remain blocked. Three inherited Prisma advisory entries remain unresolved, and production security acceptance stays open. [P15 security setup and verification](P15_SETUP.md)

## P16 implementation and verification

PostgreSQL-backed evaluation now records pinned public-corpus versions, authorized runs, evidence-level and document-level retrieval scores, and explicit local MCP, LangGraph and security outcomes. The initial corpus contains 25 authored cases with independently unreviewed labels. The local precision gate remains below target, and production acceptance remains blocked by missing live-provider evidence. Real semantic retrieval, generated RAG and groundedness, native LLM tool selection, semantic routing and live adversarial evaluation remain open. Earlier security, deployment and provider backlog is retained. [P16 evaluation setup and measured results](P16_SETUP.md)

## P17 implementation and verification

Structured request logging, bounded OpenTelemetry traces, authenticated monitoring and exact-decimal pricing and budget records are implemented. The local application emitted real traces across PostgreSQL retrieval, evaluation, workflows and MCP. The isolated PostgreSQL budget suite verified atomic reservations and reconciliation using arithmetic fixtures. Outbound provider activation, live usage, verified billing and production acceptance remain blocked. P16's Precision@5 failure and independently unreviewed dataset status stand. [P17 setup and measurements](P17_SETUP.md)

## P18 implementation and verification

The opt-in authenticated Socket.IO gateway and React resource synchronization hook are implemented. Local verification used actual WebSocket and Engine.IO polling connections, PostgreSQL-backed invalidations, session and membership revocation checks, and authoritative REST resynchronization after restart. Production writes and hosted provider calls remain disabled. Public HTTPS and multi-instance delivery remain open. P16 acceptance history and the separate Personal AI Assistant roadmap remain unchanged. [P18 setup and verification](P18_SETUP.md)

## P19 implementation and verification

Authenticated fetch SSE, durable execution admission, cancellation and REST status recovery are implemented. Local verification used actual PostgreSQL keyword retrieval and confirmed heartbeat, authorization, cancellation, disconnect and interrupted process recovery. Gemini and Groq native protocol implementations passed isolated fixtures. Hosted streaming, verified usage and billing, public HTTPS and full browser verification remain open. P16 acceptance and the separate Personal AI Assistant roadmap remain unchanged. [P19 setup and verification](P19_SETUP.md)

## P20 implementation and verification

The authenticated React workspace integrates collection retrieval, documents, private conversations, explicit workflows, approvals, read-only tickets, evaluation and monitoring. It uses the existing Socket.IO and authenticated SSE clients and preserves buffered provider output and authoritative REST recovery. Production business writes and external providers remain disabled. Chromium sandbox startup remains blocked, so desktop and mobile browser acceptance is pending. The P16 Precision@5 failure of 0.24 against 0.60, independently unreviewed labels, earlier browser and capacity backlog, and separate Personal AI Assistant roadmap remain unchanged. [P20 setup and verification](P20_SETUP.md)

## P21 implementation and verification

Local execution profiles, lifecycle commands and configurable ports were verified on Cloud Linux. Disposable PostgreSQL benchmarks observed fewer idle ingestion claim cycles and measured local WebSocket and SSE admissions up to 50 and 10 respectively. Request latency and memory results were mixed. The configured database cgroup limits were not enforced by the verification daemon. Target WSL2, sustained load, hosted providers and browser acceptance remain open. Existing migrations, collections, acceptance history and the separate Personal AI Assistant roadmap remain unchanged. [P21 setup and measurements](P21_SETUP.md)
