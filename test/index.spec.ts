import { describe, it, expect } from 'vitest';
import { SELF } from 'cloudflare:test';

const URL = 'https://example.com/v1/chat/completions';

describe('Chat Completions API', () => {
	it.each(['GET', 'POST'])('returns 404 for unknown path using %s', async (method) => {
		const res = await SELF.fetch('https://example.com/unknown', { method });

		expect(res.status).toBe(404);
	});

	it('returns 405 for wrong HTTP method', async () => {
		const res = await SELF.fetch(URL, {
			method: 'GET',
		});

		expect(res.status).toBe(405);
	});

	it('returns 401 for missing authorization', async () => {
		const res = await SELF.fetch(URL, {
			method: 'POST',
		});

		expect(res.status).toBe(401);
	});

	it('returns 401 for empty bearer token', async () => {
		const res = await SELF.fetch(URL, {
			method: 'POST',
			headers: {
				Authorization: 'Bearer   ',
			},
		});

		expect(res.status).toBe(401);
	});

	it('returns 400 for malformed JSON', async () => {
		const res = await SELF.fetch(URL, {
			method: 'POST',
			headers: {
				Authorization: 'Bearer test-tenant',
				'Content-Type': 'application/json',
			},
			body: '{broken',
		});

		expect(res.status).toBe(400);
	});

	it('returns 400 for invalid fields', async () => {
		const res = await SELF.fetch(URL, {
			method: 'POST',
			headers: {
				Authorization: 'Bearer test-tenant',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: '',
				messages: [],
			}),
		});

		expect(res.status).toBe(400);
	});

	it('returns 413 when estimated token cost exceeds bucket capacity', async () => {
		const res = await SELF.fetch(URL, {
			method: 'POST',
			headers: {
				Authorization: 'Bearer tenant-oversized-http',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: '@cf/meta/llama-3.1-8b-instruct',
				messages: [{ role: 'user', content: 'hello' }],
				max_tokens: 5000,
			}),
		});

		expect(res.status).toBe(413);
		expect(res.headers.get('Retry-After')).toBeNull();
		expect(res.headers.get('X-RateLimit-Remaining')).toBe('4000');
	});
});
