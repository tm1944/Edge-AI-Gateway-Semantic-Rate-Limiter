# Edge AI gateway and semantic rate limiter

[![CI](https://github.com/tm1944/Edge-AI-Gateway-Semantic-Rate-Limiter/actions/workflows/ci.yml/badge.svg)](https://github.com/tm1944/Edge-AI-Gateway-Semantic-Rate-Limiter/actions/workflows/ci.yml)

This prototype exposes an OpenAI-shaped `/v1/chat/completions` proxy built in TypeScript on Cloudflare Workers. It reserves an estimated token budget before inference and can reuse a previous answer for a semantically similar prompt. The current endpoint is for non-streaming completions.

The Worker uses SQLite-backed Durable Objects, Workers AI, Cloudflare AI Gateway, Vectorize, and KV. Vitest runs the test suite inside the `workerd` runtime.

## Request flow

The Worker validates each request and reserves tokens before looking in the semantic cache. A cache hit skips generation; a miss calls the upstream model through AI Gateway. Validation, rate limiting, and semantic caching are complete. Streaming and circuit breaking are next.

```mermaid
flowchart LR
    Client["Client POST /v1/chat/completions"] --> Validate["1. Validate Bearer Format and JSON"]

    subgraph RL["2. Rate Limiter (SQLite Durable Object)"]
        direction TB
        Reserve["Lazy Refill and Reserve Estimated Tokens"]
    end

    Validate --> Reserve
    Reserve -- "Over Budget" --> Reject["429 Too Many Requests + Retry-After"]

    subgraph SC["3. Semantic Cache"]
        direction TB
        Embed["Workers AI Embeds Prompt (768 dims)"] --> Vec["Vectorize Cosine Match > 0.95"]
        Vec -- "Match" --> KV["KV Fetches Cached Reply"]
    end

    Reserve -- "Allowed, cache eligible" --> Embed
    Reserve -- "Allowed, cache bypassed" --> Run
    KV -- "Found" --> Hit["200 Cache Hit + 10-Token Cost"]

    subgraph LLM["4. Upstream AI Gateway"]
        direction TB
        Run["Call Model via AI Gateway"] --> Reconcile["Reconcile Actual Tokens in SQLite"]
        Reconcile --> Save["Cache eligible replies: KV then Vectorize"]
    end

    Embed -- "Lookup error" --> Run
    Vec -- "Miss" --> Run
    KV -- "Expired" --> Run
    Save --> Done["200 OK + X-RateLimit-Remaining"]
    Run -- "Upstream error" --> Refund["Refund reservation and return 502"]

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

1. **Request validation.** The Worker in `src/index.ts` and validator in `src/types.ts` check the route, HTTP method, `Authorization` bearer format, and JSON body with strict TypeScript types and no `any` casts. Bad requests return `400`, `401`, `404`, or `405` before calling storage or model bindings.
2. **Per-tenant token budgets.** Counting raw HTTP requests fails for language models because a five-word question and a long document consume different amounts of compute. The supplied bearer value is used as a demo tenant label and maps through `env.RATE_LIMITER.idFromName(tenantID)` to its own SQLite-backed Durable Object in `src/rate-limiter.ts`.
3. **Synchronous atomic state updates.** Inside the Durable Object, `reserve` and `reconcile` execute synchronous `ctx.storage.sql` queries with zero `await` calls between reading and writing the balance. Each call computes earned tokens from the milliseconds elapsed since `last_refill_ms` at 100 tokens per second, then clamps the balance at the 4,000-token capacity.
4. **Two-phase token accounting.** You do not know the exact token cost of a language model reply until the model finishes. The Worker reserves an estimated prompt and completion cost before calling `env.AI.run` through Cloudflare AI Gateway, so concurrent requests reserve against the same available balance rather than spending it twice. After the model responds, the Worker reconciles the estimate when `usage.total_tokens` is available. If the upstream call fails, the Worker refunds the full reservation before returning `502`.
5. **Semantic caching.** After `reserve` succeeds, `src/semantic-cache.ts` formats each message's `role` and `content` into one string, generates a 768-float embedding with `@cf/baai/bge-base-en-v1.5`, and queries `SEMANTIC_INDEX` with `topK: 1` inside `namespace: model`. When the top match scores strictly above `0.95` and `RESPONSE_CACHE` still holds the entry, the Worker skips the upstream model, reconciles the bucket to a flat 10-token cache hit cost, and returns the cached JSON with `X-Cache-Status: HIT` and `X-Cache-Similarity`. Requests with `temperature` above `0.3` bypass cache reads and writes. On a cache miss or an expired KV entry, the Worker calls the upstream model, writes the reply to KV with a one-hour `expirationTtl` before upserting the vector into Vectorize under the same UUID, and returns `X-Cache-Status: MISS`.

## Built and verified

- **Platform bindings.** `wrangler.jsonc` configures `AI`, `AI_GATEWAY_ID`, `RATE_LIMITER` with a `new_sqlite_classes` migration, `RESPONSE_CACHE`, and `SEMANTIC_INDEX`. `npm run cf-typegen` generates the matching `Env` types in `worker-configuration.d.ts`.
- **OpenAI-compatible endpoint.** `src/index.ts` handles `POST /v1/chat/completions` and forwards validated prompts to Workers AI through Cloudflare AI Gateway.
- **Token-bucket rate limiter.** `src/rate-limiter.ts` persists `tokens_remaining`, `last_refill_ms`, `capacity`, and `refill_rate` in Durable Object SQLite. Requests whose estimated cost exceeds bucket capacity return `413` without draining tokens; over-budget bursts return `429` with `Retry-After` and `X-RateLimit-Remaining` headers. Allowed responses include `X-RateLimit-Remaining`.
- **Semantic cache.** `src/semantic-cache.ts` implements `get_embeddings`, `cache_lookup`, and `cache_write`, wired into `src/index.ts` behind `try/catch` guards so cache errors fall back cleanly to the upstream model. Responses include `X-Cache-Status`, `X-Cache-Similarity`, and `X-RateLimit-Remaining`.
- **Automated tests.** `npx tsc --noEmit` exits with zero errors and `npx vitest run` passes 24 tests across `test/index.spec.ts` (8), `test/rate-limiter.test.ts` (8), and `test/semantic-cache.test.ts` (8). Rate-limiter tests verify concurrent bursts (10 simultaneous 800-token reservations against a 4,000-token bucket where 5 succeed and 5 fail with `retryAfter` of at least 1 second), oversized request rejection (`413`), time-based refill, capacity clamping, partial and full refunds, overage clamping to zero, and tenant isolation. Semantic-cache tests verify `score > 0.95` hits, `0.94` and `0.95` boundary misses, per-model namespace isolation, expired KV fallback to miss, high-temperature bypass, KV and Vectorize writes with matching ID and TTL, and end-to-end hit headers with 10-token reconciliation.

## Prototype limits

- The Worker checks bearer format but does not verify identity. Cache entries are scoped by model, not tenant; test locally with synthetic prompts and add real authentication and tenant-scoped caching before sharing a deployment.
- The 10-token cache-hit charge is an internal accounting choice, not a measurement of provider billing. Expiring a KV entry does not delete its Vectorize record; stale matches are treated as cache misses.
- No end-to-end load-test results, latency savings, or availability figures are claimed here.

## Planned work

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
