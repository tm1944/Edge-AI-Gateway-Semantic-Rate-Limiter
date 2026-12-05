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
import { create_valid_request_type } from './types';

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
			return Response.json({ error: 'Upstream Error' }, { status: 502 });
		}
		return Response.json(aiResponse);
	},
} satisfies ExportedHandler<Env>;
