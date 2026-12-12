import { ChatCompletionRequest, RequestMessage } from './types';

export async function get_embeddings(messages: RequestMessage[], env: Env): Promise<number[]> {
	let message = '';
	for (const m of messages) {
		message += m.role + ': ';
		message += m.content + '\n';
	}
	const embeddings = await env.AI.run('@cf/baai/bge-base-en-v1.5', {
		text: message,
	});
	if ('data' in embeddings) {
		const vector = embeddings.data?.[0];
		if (vector !== undefined) {
			return vector;
		}
	}
	throw new Error('Workers AI returned no embedding for the input text.');
}

export async function cache_lookup(
	typed_request: ChatCompletionRequest,
	env: Env,
): Promise<
	| { hit: true; status: 'HIT'; cached_payload: string; similarity_score: number }
	| { hit: false; status: 'MISS'; vector: number[] | null; similarity_score: number }
> {
	if (typed_request.temperature !== undefined && typed_request.temperature > 0.3) {
		return { hit: false, status: 'MISS', vector: null, similarity_score: 0 };
	}
	let vector = await get_embeddings(typed_request.messages, env);
	let results = await env.SEMANTIC_INDEX.query(vector, { topK: 1, namespace: typed_request.model });
	if (results.matches.length > 0 && results.matches[0].score > 0.95) {
		let cached_answer = await env.RESPONSE_CACHE.get(results.matches[0].id, { type: 'text' });
		if (cached_answer === null) {
			return { hit: false, status: 'MISS', vector: vector, similarity_score: results.matches[0]?.score ?? 0 };
		}
		return { hit: true, status: 'HIT', cached_payload: cached_answer, similarity_score: results.matches[0].score };
	}
	return { hit: false, status: 'MISS', vector: vector, similarity_score: results.matches[0]?.score ?? 0 };
}

export async function cache_write(aiResponse: unknown, env: Env, vector: number[], model: string, ttlSeconds: number) {
	let cache_id = crypto.randomUUID();
	if (typeof aiResponse === 'object' && aiResponse !== null) {
		let aiResponse_string = JSON.stringify(aiResponse);
		if (typeof aiResponse_string === 'string') {
			await env.RESPONSE_CACHE.put(cache_id, aiResponse_string, { expirationTtl: ttlSeconds });
			await env.SEMANTIC_INDEX.upsert([
				{
					id: cache_id,
					values: vector,
					namespace: model,
				},
			]);
		}
	}
}
