import { DurableObject } from 'cloudflare:workers';

type DO_STATE = {
	id: number;
	tokens_remaining: number;
	last_refill_ms: number;
	capacity: number;
	refill_rate: number;
};

export type ReserveResult =
	| { allowed: true; remaining: number }
	| { allowed: false; reason: 'exceeds_capacity'; capacity: number; remaining: number }
	| { allowed: false; reason: 'rate_limited'; remaining: number; retryAfter: number };

export class RateLimiter extends DurableObject<Env> {
	sql: SqlStorage;
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;

		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS DO_state(
			id INTEGER PRIMARY KEY ,
			tokens_remaining REAL NOT NULL,
			last_refill_ms INTEGER NOT NULL,
			capacity INTEGER NOT NULL,
			refill_rate REAL NOT NULL
			)`);
		this.sql.exec(
			`
				INSERT OR IGNORE INTO DO_state
				VALUES (1,?,?,?,?)`,
			4000,
			Date.now(),
			4000,
			100,
		);
	}

	private refillState(now: number): DO_STATE {
		const state = this.sql.exec<DO_STATE>(`SELECT * FROM DO_state WHERE id = 1`).one();
		const elapsed_seconds = Math.max(0, (now - state.last_refill_ms) / 1000);
		state.tokens_remaining = Math.min(state.capacity, elapsed_seconds * state.refill_rate + state.tokens_remaining);
		return state;
	}

	reserve(estimated_token_cost: number): ReserveResult {
		const now = Date.now();
		const state = this.refillState(now);

		if (estimated_token_cost > state.capacity) {
			return {
				allowed: false,
				reason: 'exceeds_capacity',
				capacity: state.capacity,
				remaining: state.tokens_remaining,
			};
		}

		if (state.tokens_remaining >= estimated_token_cost) {
			state.tokens_remaining = state.tokens_remaining - estimated_token_cost;
			state.last_refill_ms = now;

			this.sql.exec(
				`
				UPDATE DO_state
				SET tokens_remaining = ?,
					last_refill_ms = ?
				WHERE ID = 1
				`,
				state.tokens_remaining,
				state.last_refill_ms,
			);
			return { allowed: true, remaining: state.tokens_remaining };
		}

		const deficit = (estimated_token_cost - state.tokens_remaining) / state.refill_rate;
		const retryAfter = Math.max(1, Math.ceil(deficit));
		return { allowed: false, reason: 'rate_limited', remaining: state.tokens_remaining, retryAfter };
	}

	reconcile(reserved_tokens: number, actual_cost: number): number {
		const now = Date.now();
		const state = this.refillState(now);

		const delta = reserved_tokens - actual_cost;
		state.tokens_remaining = Math.min(state.capacity, Math.max(0, state.tokens_remaining + delta));
		this.sql.exec(
			`
				UPDATE DO_state
				SET tokens_remaining = ?,
					last_refill_ms = ?
				WHERE ID = 1
				`,
			state.tokens_remaining,
			now,
		);
		return state.tokens_remaining;
	}
}
