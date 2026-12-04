# Edge AI gateway and semantic rate limiter

An OpenAI-compatible `/v1/chat/completions` proxy built in TypeScript on Cloudflare Workers. The Worker enforces per-tenant token rate limits with SQLite-backed Durable Objects, caches semantically similar prompts with Workers AI embeddings, Vectorize, and KV, streams Server-Sent Events, and fails over to a fallback model when an upstream provider degrades.

## Architecture

Each `POST /v1/chat/completions` request passes through four stages:

1. The Worker entrypoint in `src/index.ts` validates the route, HTTP method, `Authorization: Bearer` tenant key, and JSON body.
2. A per-tenant `RateLimiter` Durable Object tracks a lazy-refill token bucket in embedded SQLite, reserves estimated tokens before inference, and reconciles actual token usage after inference.
3. The semantic cache embeds the prompt with `@cf/baai/bge-base-en-v1.5`, queries Vectorize for cosine similarity above 0.95, and reads the cached JSON completion from KV on a hit.
4. On a cache miss, a three-state circuit breaker routes the call through Cloudflare AI Gateway to the primary model or a fallback model, while `ctx.waitUntil()` writes cache entries and reconciles tokens after the response finishes.

## Done so far

- Created the TypeScript Cloudflare Worker project with Vitest and `@cloudflare/vitest-plugin`.
- Configured all platform bindings in `wrangler.jsonc`: `AI`, `AI_GATEWAY_ID` (`llm-gateway`), `RATE_LIMITER` (`RateLimiter` with a `new_sqlite_classes` migration), `RESPONSE_CACHE` (KV), and `SEMANTIC_INDEX` (Vectorize, 768 dimensions, cosine metric).
- Generated typed `Env` definitions in `worker-configuration.d.ts` with `npm run cf-typegen`.
- Exported the `RateLimiter` Durable Object class from `src/index.ts`.
- Implemented `/v1/chat/completions` route checks (`404`), `POST` method checks (`405`), `Authorization: Bearer` tenant extraction (`401`), and JSON syntax checks (`400`) in `src/index.ts`.
- Verified remote `env.AI.run()` execution locally with `npx wrangler dev`.

## Remaining work

- **Phase 0 completion.** Finish strict request body validation without `any`, forward validated requests to `env.AI.run()` through `AI_GATEWAY_ID`, normalize responses into the OpenAI completion shape, and add Vitest tests for `400`, `401`, `404`, and `405` responses.
- **Phase 1: Token-bucket rate limiter.** Store `tokens_remaining`, `last_refill_ms`, `capacity`, and `refill_rate` in each tenant's Durable Object SQLite database. Return `429` with `Retry-After` and `X-RateLimit-Remaining` headers, and test concurrent bursts in Vitest.
- **Phase 2: Semantic cache.** Generate 768-float embeddings with `@cf/baai/bge-base-en-v1.5`, search Vectorize with a 0.95 cosine threshold, store completion JSON in KV with a TTL, return `X-Cache-Status` and `X-Cache-Similarity` headers, and fall back to a miss when a KV entry expires.
- **Phase 3: Streaming and circuit breaker.** Support `stream: true` via a `TransformStream` without buffering full responses, run post-stream token reconciliation and cache writes in `ctx.waitUntil()`, and track upstream `429` and `5xx` errors in a `CLOSED`, `OPEN`, and `HALF_OPEN` circuit breaker with failover to `@cf/meta/llama-3.1-8b-instruct-fast`.
- **Phase 4: Load testing, dashboard, and post-mortem.** Run a k6 load test with a 30 percent semantically repeated prompt distribution, serve a live one-page dashboard for cache hit rate, p99 hit and miss latency, and estimated dollars saved, deploy to `workers.dev`, and document one measured tradeoff in a 500-word post-mortem.

## Local commands

```zsh
npm run cf-typegen   # Regenerate Env types from wrangler.jsonc
npx tsc --noEmit     # Type-check TypeScript
npx vitest run       # Run Vitest suite in workerd
npm run dev          # Start local Wrangler server on http://localhost:8787
npm run deploy       # Deploy Worker to Cloudflare
```
