import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src';
import { cache_lookup, cache_write } from '../src/semantic-cache';
import type { ChatCompletionRequest } from '../src/types';

const request: ChatCompletionRequest = {
	model: 'model-a',
	messages: [{ role: 'user', content: 'Hello' }],
};
const vector = [0.2, 0.8];
const payload = JSON.stringify({ response: 'Cached answer' });
const matchId = 'entry-1';

function fakeBindings(score = 0.98, cachedValue: string | null = payload) {
	const AI = { run: vi.fn().mockResolvedValue({ data: [vector] }) };
	const SEMANTIC_INDEX = {
		query: vi.fn().mockResolvedValue({ matches: [{ id: matchId, score }] }),
		upsert: vi.fn(),
	};
	const RESPONSE_CACHE = { get: vi.fn().mockResolvedValue(cachedValue), put: vi.fn() };
	const limiter = {
		reserve: vi.fn().mockResolvedValue({ allowed: true, remaining: 1000 }),
		reconcile: vi.fn().mockResolvedValue(1000),
	};
	const RATE_LIMITER = {
		idFromName: vi.fn().mockReturnValue('tenant'),
		get: vi.fn().mockReturnValue(limiter),
	};
	// The handler accepts full Cloudflare bindings. The doubles implement the methods it calls.
	const env = { AI, SEMANTIC_INDEX, RESPONSE_CACHE, RATE_LIMITER, AI_GATEWAY_ID: 'test' } as unknown as Env;
	return { env, AI, SEMANTIC_INDEX, RESPONSE_CACHE, limiter };
}

describe('semantic cache', () => {
	it('writes the JSON payload with its TTL and indexes the same ID in the model namespace', async () => {
		const { env, RESPONSE_CACHE, SEMANTIC_INDEX } = fakeBindings();
		const answer = { response: 'New answer' };
		await cache_write(answer, env, vector, request.model, 600);

		expect(RESPONSE_CACHE.put).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/\S/), JSON.stringify(answer), { expirationTtl: 600 },
		);
		const [id] = RESPONSE_CACHE.put.mock.calls[0];
		expect(SEMANTIC_INDEX.upsert).toHaveBeenCalledExactlyOnceWith([
			{ id, values: vector, namespace: request.model },
		]);
	});

	it('serves a cached completion and charges the 10-token hit cost', async () => {
		const { env, AI, RESPONSE_CACHE, SEMANTIC_INDEX, limiter } = fakeBindings(0.97);
		limiter.reconcile.mockResolvedValue(1042);
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request('https://example.com/v1/chat/completions', {
			method: 'POST',
			headers: { Authorization: 'Bearer tenant', 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...request, max_tokens: 50 }),
		}), env, ctx);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(payload);
		expect(response.headers.get('Content-Type')).toContain('application/json');
		expect(response.headers.get('X-Cache-Status')).toBe('HIT');
		expect(response.headers.get('X-Cache-Similarity')).toBe('0.97');
		expect(response.headers.get('X-RateLimit-Remaining')).toBe('1042');
		// "Hello" costs two estimated prompt tokens, plus the 50 requested output tokens.
		expect(limiter.reserve).toHaveBeenCalledExactlyOnceWith(52);
		expect(limiter.reconcile).toHaveBeenCalledExactlyOnceWith(52, 10);
		expect(AI.run.mock.calls.map(([model]) => model)).toEqual(['@cf/baai/bge-base-en-v1.5']);
		expect(RESPONSE_CACHE.put).not.toHaveBeenCalled();
		expect(SEMANTIC_INDEX.upsert).not.toHaveBeenCalled();
	});

	it('returns the matching KV payload for a score above 0.95', async () => {
		const { env, RESPONSE_CACHE } = fakeBindings(0.98);
		expect(await cache_lookup(request, env)).toEqual({
			hit: true, status: 'HIT', cached_payload: payload, similarity_score: 0.98,
		});
		expect(RESPONSE_CACHE.get).toHaveBeenCalledWith(matchId, { type: 'text' });
	});

	it.each([0.94, 0.95])('returns MISS without reading KV for score %s', async (score) => {
		const { env, RESPONSE_CACHE } = fakeBindings(score);
		expect(await cache_lookup(request, env)).toEqual({
			hit: false, status: 'MISS', vector, similarity_score: score,
		});
		expect(RESPONSE_CACHE.get).not.toHaveBeenCalled();
	});

	it('queries a separate namespace for each model given the same messages', async () => {
		const { env, SEMANTIC_INDEX } = fakeBindings();
		await cache_lookup(request, env);
		await cache_lookup({ ...request, model: 'model-b' }, env);
		expect(SEMANTIC_INDEX.query).toHaveBeenNthCalledWith(1, vector, expect.objectContaining({ namespace: 'model-a' }));
		expect(SEMANTIC_INDEX.query).toHaveBeenNthCalledWith(2, vector, expect.objectContaining({ namespace: 'model-b' }));
	});

	it('generates a fresh response and bypasses all cache reads and writes at high temperature', async () => {
		const { env, AI, SEMANTIC_INDEX, RESPONSE_CACHE } = fakeBindings();
		const fresh = { response: 'Fresh answer' };
		AI.run.mockResolvedValue(fresh);
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request('https://example.com/v1/chat/completions', {
			method: 'POST',
			headers: { Authorization: 'Bearer tenant', 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...request, temperature: 0.8 }),
		}), env, ctx);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(200);
		expect(response.headers.get('X-Cache-Status')).toBe('MISS');
		expect(await response.json()).toEqual(fresh);
		expect(AI.run.mock.calls.map(([model]) => model)).toEqual([request.model]);
		expect(SEMANTIC_INDEX.query).not.toHaveBeenCalled();
		expect(RESPONSE_CACHE.get).not.toHaveBeenCalled();
		expect(RESPONSE_CACHE.put).not.toHaveBeenCalled();
		expect(SEMANTIC_INDEX.upsert).not.toHaveBeenCalled();
	});

	it('returns MISS when the matching vector outlives its KV entry', async () => {
		const { env, RESPONSE_CACHE } = fakeBindings(0.99, null);
		expect(await cache_lookup(request, env)).toEqual({
			hit: false, status: 'MISS', vector, similarity_score: 0.99,
		});
		expect(RESPONSE_CACHE.get).toHaveBeenCalledWith(matchId, { type: 'text' });
	});
});
