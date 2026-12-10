# P03 general-answer API

Use Node.js 24 and the [P02 setup](P02_SETUP.md) for PostgreSQL, Prisma and the shared temporary `COLLECTIONS_API_KEY`. Run commands from the repository root. The API listens on loopback and the existing React app still checks `/api/health`.

## Provider configuration

Configure only providers for which you have authorized access. Set credentials in the server environment or the ignored root `.env`. The following values are required per enabled provider.

| Provider | Server variables | Output |
| --- | --- | --- |
| Gemini | `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_CONTEXT_TOKENS` | Gemini generateContent JSON Schema output |
| Groq | `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_CONTEXT_TOKENS` | `GROQ_OUTPUT_MODE=json_schema` for models supporting strict schema output. The default `json_object` uses JSON mode with local schema validation. |

There are no default models. Free-tier quotas, supported models and structured-output support can change by account or region. Before filling in a model ID, confirm availability in your account, pricing, structured-output support and context size. Set the context value to the documented window, or the smaller documented input limit if the provider publishes separate input and output limits. No live model call was made during P03 verification. [Gemini models](https://ai.google.dev/gemini-api/docs/models) · [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing) · [Gemini structured output](https://ai.google.dev/gemini-api/docs/structured-output) · [Groq models](https://console.groq.com/docs/models) · [Groq rate limits](https://console.groq.com/docs/rate-limits) · [Groq structured output](https://console.groq.com/docs/structured-outputs)

The server uses fixed HTTPS endpoints at `generativelanguage.googleapis.com` and `api.groq.com`. A restricted cloud environment needs the matching outbound access before a live test. Where the host uses an HTTP proxy, `NODE_USE_ENV_PROXY=1` enables Node's environment-based proxy support for native fetch. Keep credentials server-side, outside `VITE_*` variables. Prompts sent to a provider are subject to that provider's data policy.

## Request and response

Use development Swagger at `/api/docs` or send `POST /api/ai/generate` with `Content-Type: application/json` and the existing `X-API-Key` header. The request body accepts exactly two fields.

```json
{"provider":"gemini","prompt":"In one sentence, explain what a UUID is."}
```

The response includes `answer`, `limitations` and server-generated `metadata` with the configured provider/model, prompt version, latency and provider-reported usage. Usage is `null` when absent. Individual unreported token counts are omitted. Answers are general model outputs with no document retrieval or verified citations.

The endpoint validates up to 8,000 input characters and requests at most 512 output tokens. It checks the UTF-8 byte length of system and user text plus a framing and output allowance against the configured context limit. This is a conservative estimate for the supported tokenizers, and the provider may still enforce its own limits.

The default overall deadline is 30 seconds. Set `LLM_TIMEOUT_MS` to a positive integer up to 120,000 to override it. One retry is permitted for eligible network failures and HTTP 429, 500, 502, 503 and 504, with at least 200 ms delay and any longer `Retry-After` applied only if it fits the deadline. There is no provider fallback. Invalid upstream responses are rejected with 502 and timeouts return 504.

The service admits up to two concurrent generation requests, five outbound attempts per rolling minute and 50 per rolling 24 hours across both providers. Retries count as attempts. Local limits return 429. Counters are in memory, reset on restart and are unsuitable for durable production billing control. Generation logs record provider, model, outcome, attempt count, latency and available reported usage. Prompts, generated text, keys and upstream error bodies stay out of those logs.

## Verify

```sh
npm run db:generate
npm run typecheck
npm run lint
npm run build
npm run test:llm -w @aka/api
```

The focused tests use synthetic provider responses. With provider settings blank, an authenticated request returns 503 and makes no outbound call. To verify live access, use one short request per authorized provider and record only the returned token metadata. Stop the API and React when finished and use `docker compose stop` to retain the database volume.
