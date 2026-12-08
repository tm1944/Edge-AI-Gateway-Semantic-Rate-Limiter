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

import { create_valid_request_type } from './types';
import { RateLimiter } from './rate-limiter';
export { RateLimiter };

export default {
	async fetch(request, env, ctx): Promise<Response> {
		//basic auth checks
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
			return Response.json({ error: 'No Bearer Token' }, { status: 401 });
		}

		let raw_body: unknown;

		try {
			raw_body = await request.json();
		} catch {
			return Response.json({ error: 'Invalid Json' }, { status: 400 });
		}

		// send to create a typed request object
		let validated_req_object = create_valid_request_type(raw_body);

		if (!validated_req_object.ok) {
			return Response.json({ error: validated_req_object.value }, { status: 400 });
		}

		//estimate cost of input tokens
		let total_messages_len: number = 0;
		for (const msg of validated_req_object.value.messages) {
			total_messages_len = total_messages_len + msg.content.length;
		}
		let estimated_prompt_tokens: number = Math.ceil(total_messages_len / 4) + (validated_req_object.value.max_tokens ?? 256);

		//get DO instant
		let id = env.RATE_LIMITER.idFromName(tenantID);
		let stub = env.RATE_LIMITER.get(id);

		let allowed_request_object = await stub.reserve(estimated_prompt_tokens);
		// if not allowed send back response with retry and remaining headers
		if (!allowed_request_object.allowed) {
			return Response.json(
				{ error: 'Too Many Requests' },
				{
					status: 429,
					headers: {
						'Retry-After': String(allowed_request_object.retryAfter),
						'X-RateLimit-Remaining': String(Math.floor(allowed_request_object.remaining)),
					},
				},
			);
		}

		// validated object we pass to the Env.AI
		let aiResponse: unknown;
		try {
			aiResponse = await env.AI.run(
				validated_req_object.value.model,
				{
					messages: validated_req_object.value.messages,
					temperature: validated_req_object.value.temperature,
					max_tokens: validated_req_object.value.max_tokens,
					stream: validated_req_object.value.stream,
				},
				{
					gateway: {
						id: env.AI_GATEWAY_ID,
					},
				},
			);
		} catch (err) {
			console.log(err);
			let remaining = await stub.reconcile(estimated_prompt_tokens, 0); // return the estimated tokens
			return Response.json({ error: 'Upstream Error' }, { status: 502 });
		}

		let remaining = allowed_request_object.remaining;
		// reconciling overestimated tokens
		if (aiResponse !== null && typeof aiResponse === 'object') {
			if (
				'usage' in aiResponse &&
				typeof aiResponse.usage === 'object' &&
				aiResponse.usage !== null &&
				'total_tokens' in aiResponse.usage &&
				typeof aiResponse.usage.total_tokens === 'number'
			) {
				remaining = await stub.reconcile(estimated_prompt_tokens, aiResponse.usage.total_tokens);
			}
		}
		return Response.json(aiResponse, {
			status: 200,
			headers: { 'X-RateLimit-Remaining': String(Math.floor(remaining)) },
		});
	},
} satisfies ExportedHandler<Env>;
