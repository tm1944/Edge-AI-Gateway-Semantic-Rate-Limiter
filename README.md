# Edge AI gateway and semantic rate limiter

This project is an OpenAI-compatible `/v1/chat/completions` proxy built in TypeScript on Cloudflare Workers. It runs in front of language models to cap per-tenant token spend, reuse answers for questions that mean the same thing, and route around failing models.

The Worker uses SQLite-backed Durable Objects, Workers AI, Cloudflare AI Gateway, Vectorize, and KV. Vitest runs the test suite inside the `workerd` runtime.

## Request flow

Each request goes through validation, per-tenant token rate limiting, and semantic caching before calling an upstream language model. Validation and rate limiting are complete. Semantic caching is next.

```mermaid
flowchart TD
    A["Client sends POST /v1/chat/completions"] --> B["Worker validates auth and JSON body"]
    B --> C["Durable Object reserves estimated tokens"]
    C -- "Not enough tokens" --> Z["Return 429 with Retry-After"]
    C -- "Allowed" --> D{"Cacheable request?"}
    D -- "No" --> H["Call upstream model via AI Gateway"]
    D -- "Yes" --> E["Workers AI embeds prompt with bge-base-en-v1.5"]
    E --> F["Vectorize searches for closest cosine match"]
    F -- "Score above 0.95" --> G["KV fetches cached completion"]
    G -- "Found" --> HIT["Reconcile tokens and return 200 cache hit"]
    G -- "Expired" --> H
    F -- "No match" --> H
    H --> I["Save completion in KV and upsert embedding in Vectorize"]
    I --> MISS["Reconcile actual usage and return 200"]
```

## How the completed parts work

1. **Request validation.** The Worker in `src/index.ts` and validator in `src/types.ts` check the route, HTTP method, `Authorization` bearer token, and JSON body with strict TypeScript types and no `any` casts. Bad requests return `400`, `401`, `404`, or `405` before calling storage or model bindings.
2. **Per-tenant token budgets.** Counting raw HTTP requests fails for language models because a five-word question and a long document consume different amounts of compute. Each bearer token identifies one tenant and maps through `env.RATE_LIMITER.idFromName(tenantID)` to its own SQLite-backed Durable Object in `src/rate-limiter.ts`.
3. **Synchronous atomic state updates.** Inside the Durable Object, `reserve` and `reconcile` execute synchronous `ctx.storage.sql` queries with zero `await` calls between reading and writing the balance. Each call computes earned tokens from the milliseconds elapsed since `last_refill_ms` at 100 tokens per second, then clamps the balance at the 4,000-token capacity.
4. **Two-phase token accounting.** You do not know the exact token cost of a language model reply until the model finishes. The Worker reserves an estimated prompt and completion cost before calling `env.AI.run` through Cloudflare AI Gateway, so concurrent requests cannot overspend while one reply is still running. After the model responds, the Worker reconciles the estimate against `usage.total_tokens`. If the upstream call fails, the Worker refunds the full reservation before returning `502`.

## Built and verified

- **Platform bindings.** `wrangler.jsonc` configures `AI`, `AI_GATEWAY_ID`, `RATE_LIMITER` with a `new_sqlite_classes` migration, `RESPONSE_CACHE`, and `SEMANTIC_INDEX`. `npm run cf-typegen` generates the matching `Env` types in `worker-configuration.d.ts`.
- **OpenAI-compatible endpoint.** `src/index.ts` handles `POST /v1/chat/completions` and forwards validated prompts to `@cf/meta/llama-3.1-8b-instruct-fast` through Cloudflare AI Gateway.
- **Token-bucket rate limiter.** `src/rate-limiter.ts` persists `tokens_remaining`, `last_refill_ms`, `capacity`, and `refill_rate` in Durable Object SQLite. Rejected requests return `429` with `Retry-After` and `X-RateLimit-Remaining` headers. Allowed responses include `X-RateLimit-Remaining`.
- **Automated tests.** `npx tsc --noEmit` exits with zero errors and `npx vitest run` passes 14 tests across `test/index.spec.ts` and `test/rate-limiter.test.ts`. A concurrent burst test sends 10 simultaneous 800-token reservations against a 4,000-token bucket and verifies that 5 succeed and 5 fail with `retryAfter` of at least 1 second. Separate tests verify time-based refill, capacity clamping, partial and full refunds, overage clamping to zero, and isolation between tenants.

## Planned work

- **Phase 2.** Generate 768-float embeddings with `@cf/baai/bge-base-en-v1.5` and query Vectorize for a cosine similarity score above 0.95 scoped by model. Store completion payloads in KV with `expirationTtl`, return `X-Cache-Status` and `X-Cache-Similarity` headers, and treat expired KV entries as cache misses.
- **Phase 3.** Stream `stream: true` replies as Server-Sent Events through a `TransformStream` without buffering full responses. Run post-stream token reconciliation and cache writes inside `ctx.waitUntil()`. Track upstream `429` and `5xx` errors in a three-state Durable Object circuit breaker that fails over to `@cf/meta/llama-3.1-8b-instruct-fast`.
- **Phase 4.** Run a k6 load test with a 30 percent semantically repeated prompt distribution. Serve a live one-page dashboard for cache hit rate, p99 hit and miss latency, and estimated cost savings on `workers.dev`, and add a measured engineering post-mortem.

## Local commands

```zsh
npm run cf-typegen   # Regenerate Env types from wrangler.jsonc
npx tsc --noEmit     # Type-check TypeScript
npx vitest run       # Run Vitest suite in workerd
npm run dev          # Start local Wrangler server on http://localhost:8787
npm run deploy       # Deploy Worker to Cloudflare
```
