import { HttpRequestParams, HttpResponse, RequestUrlFn } from '../src/storage/S3Provider';

/** Node 22 built-in `fetch` adapter matching S3Provider's `RequestUrlFn` contract. */
export const fetchRequest: RequestUrlFn = async (params: HttpRequestParams): Promise<HttpResponse> => {
	const headers: Record<string, string> = { ...(params.headers ?? {}) };
	if (params.contentType) {
		headers['content-type'] = params.contentType;
	}

	const body = params.body instanceof ArrayBuffer
		? Buffer.from(params.body)
		: params.body;

	const response = await fetch(params.url, {
		method: params.method ?? 'GET',
		headers,
		body,
	});

	const arrayBuffer = await response.arrayBuffer();
	const responseHeaders: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		responseHeaders[key.toLowerCase()] = value;
	});

	const text = responseHeaders['content-type']?.includes('xml') || response.status >= 400
		? new TextDecoder().decode(arrayBuffer)
		: '';

	return {
		status: response.status,
		headers: responseHeaders,
		arrayBuffer,
		text,
	};
};
