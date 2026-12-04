export type RequestMessage = {
	role: 'system' | 'user' | 'assistant';
	content: string;
};

export type ChatCompletionRequest = {
	model: string;
	messages: RequestMessage[];
	stream?: boolean;
	temperature?: number;
	max_tokens?: number;
};

//discriminated union pattern so the TSX compiler stops crying
export function create_valid_request_type(raw: unknown): { ok: false; value: string } | { ok: true; value: ChatCompletionRequest } {
	// check to see if raw request is a valid object type but not an array
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return { ok: false, value: 'Raw Request is not a valid object type!' };
	}

	// convert to Record<string,unkown> so TSC compiler is happy
	const raw_request = raw as Record<string, unknown>;
	if (typeof raw_request.model !== 'string' || raw_request.model.trim().length === 0) {
		return { ok: false, value: 'Request object model is invalid!' };
	}

	// check if messages if valid array & also checking if every object
	// inside messages is a valid RequestMessage object
	if (!Array.isArray(raw_request.messages) || raw_request.messages.length === 0) {
		return { ok: false, value: 'Request object messages array invalid!' };
	}
	const roles = ['system', 'user', 'assistant'];
	const valid_messages: RequestMessage[] = [];
	for (const reqMsgObj of raw_request.messages) {
		if (typeof reqMsgObj === 'object' && reqMsgObj !== null && !Array.isArray(reqMsgObj)) {
			if (
				typeof reqMsgObj.role !== 'string' ||
				!roles.includes(reqMsgObj.role) ||
				typeof reqMsgObj.content !== 'string' ||
				reqMsgObj.content.trim().length === 0
			) {
				return { ok: false, value: 'RequestMessages contains Invalid role/content!' };
			}
		} else {
			return { ok: false, value: 'RequestMessages is a invalid object!' };
		}
		//pushing valid message objects to the valid_messages array for the valid typed Request object
		valid_messages.push(reqMsgObj);
	}

	//validated typed request object
	let validTypedRequest: ChatCompletionRequest = {
		model: raw_request.model,
		messages: valid_messages,
	};

	//validate optional fields
	if (raw_request.stream !== undefined) {
		if (typeof raw_request.stream !== 'boolean') {
			return { ok: false, value: 'Request objects stream is invalid!' };
		}
		validTypedRequest.stream = raw_request.stream;
	}
	if (raw_request.temperature !== undefined) {
		if (typeof raw_request.temperature !== 'number' || !Number.isFinite(raw_request.temperature)) {
			return { ok: false, value: 'Request objects temperature is invalid!' };
		}
		validTypedRequest.temperature = raw_request.temperature;
	}
	if (raw_request.max_tokens !== undefined) {
		if (typeof raw_request.max_tokens !== 'number' || !Number.isInteger(raw_request.max_tokens) || raw_request.max_tokens <= 0) {
			return { ok: false, value: 'Request objects max_tokens is invalid!' };
		}
		validTypedRequest.max_tokens = raw_request.max_tokens;
	}

	return { ok: true, value: validTypedRequest };
}
