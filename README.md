# Edge AI gateway and semantic rate limiter

This project is an OpenAI-compatible `/v1/chat/completions` proxy built in TypeScript on Cloudflare Workers. It runs in front of language models to cap per-tenant token spend, reuse answers for questions that mean the same thing, and route around failing models.

The Worker uses SQLite-backed Durable Objects, Workers AI, Cloudflare AI Gateway, Vectorize, and KV. Vitest runs the test suite inside the `workerd` runtime.

## Request flow

Each request goes through validation, per-tenant token rate limiting, and semantic caching before calling an upstream language model. Validation and rate limiting are complete. Semantic caching is next.

```mermaid
flowchart LR
    Client["Client POST /v1/chat/completions"] --> Validate["1. Worker Validates Auth and JSON"]

    subgraph RL["2. Rate Limiter (SQLite Durable Object)"]
        direction TB
        Reserve["Lazy Refill and Reserve Estimated Tokens"]
    end

    Validate --> Reserve
    Reserve -- "Over Budget" --> Reject["429 Too Many Requests + Retry-After"]

    subgraph SC["3. Semantic Cache (Phase 2 Planned)"]
        direction TB
        Embed["Workers AI Embeds Prompt (768 dims)"] --> Vec["Vectorize Cosine Match > 0.95"]
        Vec -- "Match" --> KV["KV Fetches Cached Reply"]
    end

    Reserve -- "Allowed" --> Embed
    KV -- "Found" --> Hit["200 Cache Hit + Reconcile Tokens"]

    subgraph LLM["4. Upstream AI Gateway"]
        direction TB
        Run["Call Model via AI Gateway"] --> Save["Save Reply to KV and Vectorize"]
        Save --> Reconcile["Reconcile Actual Tokens in SQLite"]
    end

    Vec -- "Miss" --> Run
    KV -- "Expired" --> Run
    Reconcile --> Done["200 OK + X-RateLimit-Remaining"]

    classDef client fill:#F3F4F6,stroke:#4B5563,stroke-width:2px,color:#111827
    classDef entry fill:#FFF3E6,stroke:#F6821F,stroke-width:2px,color:#7C2D12
    classDef rate fill:#EFF6FF,stroke:#2563EB,stroke-width:2px,color:#1E3A8A
    classDef reject fill:#FEF2F2,stroke:#DC2626,stroke-width:2px,color:#991B1B
    classDef cache fill:#F5F3FF,stroke:#7C3AED,stroke-width:2px,color:#4C1D95
    classDef hit fill:#ECFDF5,stroke:#059669,stroke-width:2px,color:#065F46
    classDef ai fill:#FFFBEB,stroke:#D97706,stroke-width:2px,color:#92400E

    class Client client
    class Validate entry
    class Reserve,Reconcile rate
    class Reject reject
    class Embed,Vec,KV cache
    class Hit,Done hit
    class Run,Save ai

    style RL fill:#EFF6FF,stroke:#93C5FD,stroke-width:2px,color:#1E3A8A
    style SC fill:#F5F3FF,stroke:#C4B5FD,stroke-width:2px,color:#4C1D95
    style LLM fill:#FFFBEB,stroke:#FCD34D,stroke-width:2px,color:#92400E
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
