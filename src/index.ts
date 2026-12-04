/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Bind resources to your worker in `wrangler.jsonc`. After adding bindings, a type definition for the
 * `Env` object can be regenerated with `npm run cf-typegen`.
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

import { DurableObject } from 'cloudflare:workers';

export class RateLimiter extends DurableObject<Env> {}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		if (new URL(request.url).pathname !== '/v1/chat/completions') {
			return Response.json({ error: 'Path Not Found!' }, { status: 404 });
		}

		if (request.method !== 'POST') {
			return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
		}

		const auth_token = request.headers.get('Authorization');
		if (!auth_token || !auth_token.startsWith('Bearer ')) {
			return Response.json({ error: 'Unauthorized' }, { status: 401 });
		}

		const tenantID = auth_token.slice(7).trim();

		if (!tenantID) {
			return Response.json({ error: 'Unauthorized' }, { status: 401 });
		}

		return new Response('Hello World!');
	},
} satisfies ExportedHandler<Env>;
