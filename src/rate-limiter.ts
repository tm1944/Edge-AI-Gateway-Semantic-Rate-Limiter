import { DurableObject } from 'cloudflare:workers';

type DO_STATE = {
	id: number;
	tokens_remaining: number;
	last_refill_ms: number;
	capacity: number;
	refill_rate: number;
};

export class RateLimiter extends DurableObject<Env> {
	sql: SqlStorage;
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;

		//create table
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS DO_state(
			id INTEGER PRIMARY KEY ,
			tokens_remaining REAL NOT NULL,
			last_refill_ms INTEGER NOT NULL,
			capacity INTEGER NOT NULL,
			refill_rate REAL NOT NULL
			)`);
		//init values for row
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

	reserve(estimated_token_cost: number): { allowed: true; remaining: number } | { allowed: false; remaining: number; retryAfter: number } {
		//read state from sqlite db STEP 1
		const state = this.sql.exec<DO_STATE>(`SELECT * FROM DO_state WHERE id = 1`).one();
		const now = Date.now();
		const elasped_seconds = Math.max(0, (now - state.last_refill_ms) / 1000); // get seconds since last refill
		//update tokens since last request
		// max is capacity
		state.tokens_remaining = Math.min(state.capacity, elasped_seconds * state.refill_rate + state.tokens_remaining);

		if (state.tokens_remaining >= estimated_token_cost) {
			state.tokens_remaining = state.tokens_remaining - estimated_token_cost;
			state.last_refill_ms = now;

			//update the sql state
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
			//ALLOW REQUEST
			return { allowed: true, remaining: state.tokens_remaining };
		} else {
			//calculating retry after
			const deficit = (estimated_token_cost - state.tokens_remaining) / state.refill_rate;
			const retryAfter = Math.max(1, Math.ceil(deficit));
			return { allowed: false, remaining: state.tokens_remaining, retryAfter: retryAfter };
		}
	}

	reconcile(reserved_tokens: number, actual_cost: number): number {
		const state = this.sql.exec<DO_STATE>(`SELECT * FROM DO_state WHERE id = 1`).one();
		const now = Date.now();
		const elasped_seconds = Math.max(0, (now - state.last_refill_ms) / 1000); // get seconds since last refill
		//update tokens since last request / lazy refill
		// max is capacity
		state.tokens_remaining = Math.min(state.capacity, elasped_seconds * state.refill_rate + state.tokens_remaining);
		state.last_refill_ms = now;

		//compute delta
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
