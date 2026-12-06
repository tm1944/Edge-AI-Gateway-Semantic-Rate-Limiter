import { DurableObject } from 'cloudflare:workers';

export class RateLimiter extends DurableObject<Env> {
	sql: SqlStorage;
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;

		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS DO_state(
			id INTEGER PRIMARY KEY,
			tokens_remaining REAL NOT NULL,
			last_refill_ms INTEGER NOT NULL,
			capacity INTEGER NOT NULL,
			refill_rate REAL NOT NULL
			)`);
	}
}
