import { RequestMessage } from './types';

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
