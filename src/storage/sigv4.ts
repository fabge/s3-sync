import { hmacSha256, sha256, toHex } from '../utils/sha256';

const EMPTY_PAYLOAD_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const encoder = new TextEncoder();

export interface SigV4Credentials {
	accessKeyId: string;
	secretAccessKey: string;
	region: string;
}

export interface SigV4RequestInput {
	method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
	host: string;
	path: string;
	query?: Record<string, string>;
	headers?: Record<string, string>;
	body?: Uint8Array;
	payloadHash?: string;
	date?: Date;
}

export interface SignedRequest {
	url: string;
	headers: Record<string, string>;
	contentType?: string;
}

/** RFC 3986 encoding required by AWS SigV4 (also encodes `!`, `'`, `(`, `)`, `*`). */
export function awsUriEncode(value: string): string {
	return encodeURIComponent(value).replace(
		/[!'()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

/** Encode an S3 object key into a canonical request path preserving `/` separators. */
export function encodeS3Path(key: string): string {
	if (!key) return '/';
	return '/' + key.split('/').map(awsUriEncode).join('/');
}

function buildCanonicalQueryString(query?: Record<string, string>): string {
	if (!query) return '';
	return Object.entries(query)
		.map(([k, v]) => [awsUriEncode(k), awsUriEncode(v)] as const)
		.sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
		.map(([k, v]) => `${k}=${v}`)
		.join('&');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
	const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
	return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function normalizeHeaderValue(value: string): string {
	return value.trim().replace(/\s+/g, ' ');
}

export async function signS3Request(
	input: SigV4RequestInput,
	credentials: SigV4Credentials,
): Promise<SignedRequest> {
	const { amzDate, dateStamp } = formatAmzDate(input.date ?? new Date());
	const payloadHash = input.payloadHash ?? (
		input.body && input.body.byteLength > 0
			? toHex(await sha256(input.body))
			: EMPTY_PAYLOAD_HASH
	);

	const canonicalQuery = buildCanonicalQueryString(input.query);
	const canonicalHeadersMap = new Map<string, string>();
	canonicalHeadersMap.set('host', input.host);
	canonicalHeadersMap.set('x-amz-content-sha256', payloadHash);
	canonicalHeadersMap.set('x-amz-date', amzDate);

	let contentType: string | undefined;
	for (const [key, value] of Object.entries(input.headers ?? {})) {
		const lower = key.toLowerCase();
		if (lower === 'host' || lower === 'content-length') continue;
		const normalized = normalizeHeaderValue(value);
		if (lower === 'content-type') contentType = normalized;
		canonicalHeadersMap.set(lower, normalized);
	}

	const sortedHeaderNames = [...canonicalHeadersMap.keys()].sort();
	const canonicalHeaders = sortedHeaderNames
		.map((name) => `${name}:${canonicalHeadersMap.get(name)!}\n`)
		.join('');
	const signedHeaders = sortedHeaderNames.join(';');

	const canonicalRequest = [
		input.method,
		input.path,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	].join('\n');

	const credentialScope = `${dateStamp}/${credentials.region}/s3/aws4_request`;
	const stringToSign = [
		'AWS4-HMAC-SHA256',
		amzDate,
		credentialScope,
		toHex(await sha256(encoder.encode(canonicalRequest))),
	].join('\n');

	const kDate = await hmacSha256(encoder.encode(`AWS4${credentials.secretAccessKey}`), encoder.encode(dateStamp));
	const kRegion = await hmacSha256(kDate, encoder.encode(credentials.region));
	const kService = await hmacSha256(kRegion, encoder.encode('s3'));
	const kSigning = await hmacSha256(kService, encoder.encode('aws4_request'));
	const signature = toHex(await hmacSha256(kSigning, encoder.encode(stringToSign)));

	// Omit `host` (Obsidian sets it) and `content-type` (passed via RequestUrlParam.contentType).
	const requestHeaders: Record<string, string> = {};
	for (const [name, value] of canonicalHeadersMap) {
		if (name === 'host' || name === 'content-type') continue;
		requestHeaders[name] = value;
	}
	requestHeaders['authorization'] =
		`AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

	const url = canonicalQuery
		? `https://${input.host}${input.path}?${canonicalQuery}`
		: `https://${input.host}${input.path}`;

	return { url, headers: requestHeaders, contentType };
}
