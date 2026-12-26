import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

function tenant(name: string) {
	return env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name));
}

function wait(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

describe('RateLimiter', () => {
	it('allows five of ten concurrent 800-token reservations', async () => {
		const stub = tenant('tenant-burst');
		const results = await Promise.all(Array.from({ length: 10 }, () => stub.reserve(800)));

		expect(results.filter((result) => result.allowed === true)).toHaveLength(5);
		const rejected = results.filter((result) => !result.allowed && result.reason === 'rate_limited');
		expect(rejected).toHaveLength(5);
		for (const result of rejected) {
			expect(result.retryAfter).toBeGreaterThanOrEqual(1);
		}
	});

	it('rejects reservations larger than bucket capacity without draining tokens', async () => {
		const stub = tenant('tenant-oversized');
		const oversized = await stub.reserve(4001);

		expect(oversized).toEqual({
			allowed: false,
			reason: 'exceeds_capacity',
			capacity: 4000,
			remaining: 4000,
		});
		expect(await stub.reserve(4000)).toMatchObject({ allowed: true, remaining: 0 });
	});

	it('refills an empty bucket after 1.1 seconds', async () => {
		const stub = tenant('tenant-refill');
		expect((await stub.reserve(4000)).allowed).toBe(true);
		expect((await stub.reserve(50)).allowed).toBe(false);

		await wait(1100);
		expect((await stub.reserve(50)).allowed).toBe(true);
	});

	it('caps an idle bucket at 4000 tokens', async () => {
		const stub = tenant('tenant-refill-cap');
		expect((await stub.reserve(50)).allowed).toBe(true);
		await wait(1000);

		expect(await stub.reserve(4000)).toMatchObject({ allowed: true, remaining: 0 });
		expect((await stub.reserve(500)).allowed).toBe(false);
	});

	it('refunds the unused portion of a reservation', async () => {
		const stub = tenant('tenant-refund');
		expect((await stub.reserve(2000)).allowed).toBe(true);

		const balance = await stub.reconcile(2000, 500);
		expect(balance).toBeGreaterThanOrEqual(3500);
		expect(balance).toBeLessThanOrEqual(4000);
	});

	it('caps a full refund at 4000 tokens even after refill', async () => {
		const stub = tenant('tenant-refund-cap');
		expect((await stub.reserve(500)).allowed).toBe(true);
		await wait(50);

		expect(await stub.reconcile(500, 0)).toBe(4000);
	});

	it('clamps an overage larger than the remaining balance to zero', async () => {
		const stub = tenant('tenant-overage');
		expect((await stub.reserve(3500)).allowed).toBe(true);
		expect(await stub.reconcile(3500, 4500)).toBe(0);
	});

	it('keeps tenant B at capacity when tenant A is exhausted', async () => {
		const tenantA = tenant('tenant-a');
		const tenantB = tenant('tenant-b');

		expect((await tenantA.reserve(4000)).allowed).toBe(true);
		expect((await tenantA.reserve(50)).allowed).toBe(false);
		expect((await tenantB.reserve(4000)).allowed).toBe(true);
	});
});
