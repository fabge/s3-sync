/** Minimal AWS S3 client with SigV4 signing, conditional writes, and timeouts. */

import { cloneSettings, S3Credentials, S3DownloadResult, S3HeadResult, S3ObjectInfo, S3SyncSettings } from '../types';
import { normalizeEntityTag } from '../utils/etags';
import { contentTypeForPath, normalizePrefix } from '../utils/paths';
import { toArrayBuffer } from '../utils/vaultFiles';
import { awsUriEncode, encodeS3Path, signS3Request } from './sigv4';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 250;

const REGION_PATTERN = /^[a-z0-9-]+$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export interface HttpRequestParams {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	contentType?: string;
	body?: string | ArrayBuffer;
	throw?: boolean;
}

export interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	arrayBuffer: ArrayBuffer;
	text: string;
}

export type RequestUrlFn = (params: HttpRequestParams) => Promise<HttpResponse>;

export interface S3ProviderOptions {
	requestFn: RequestUrlFn;
	/** Read per request so credentials updated outside the plugin take effect without a reload. */
	credentials: () => S3Credentials;
	timeoutMs?: number;
	transferTimeoutMs?: number;
	retryBaseDelayMs?: number;
}

class S3TimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`S3 request timed out after ${Math.round(timeoutMs / 1000)}s`);
		this.name = 'S3TimeoutError';
	}
}

export class S3Error extends Error {
	constructor(
		message: string,
		public readonly code: string,
		public readonly statusCode: number,
	) {
		super(message);
		this.name = code || 'S3Error';
	}
}

function validateBucket(bucket: string): string | null {
	if (!bucket) return 'Bucket name is required';
	if (!BUCKET_PATTERN.test(bucket) || bucket.includes('..')) {
		return `Invalid bucket name: "${bucket}"`;
	}
	return null;
}

function validateRegion(region: string): string | null {
	if (!region) return 'AWS S3 requires a region';
	if (!REGION_PATTERN.test(region)) {
		return `Invalid AWS region: "${region}"`;
	}
	return null;
}

function validateConnectionSettings(settings: S3SyncSettings, credentials: S3Credentials): string[] {
	const errors: string[] = [];
	const bucketError = validateBucket(settings.bucket);
	if (bucketError) errors.push(bucketError);
	if (!credentials.accessKeyId) errors.push('Access Key ID is required');
	if (!credentials.secretAccessKey) errors.push('Secret Access Key is required');
	const regionError = validateRegion(settings.region);
	if (regionError) errors.push(regionError);
	return errors;
}

function decodeXmlEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
		if (entity === 'amp') return '&';
		if (entity === 'lt') return '<';
		if (entity === 'gt') return '>';
		if (entity === 'quot') return '"';
		if (entity === 'apos') return "'";
		if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
		return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
	});
}

function extractXmlTag(xml: string, tag: string): string | undefined {
	const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
	return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : undefined;
}

function parseListObjectsXml(xml: string): {
	objects: S3ObjectInfo[];
	nextContinuationToken?: string;
} {
	if (!/<ListBucketResult[\s>]/.test(xml) || !xml.includes('</ListBucketResult>')) {
		throw new Error('Incomplete or malformed S3 ListObjectsV2 response');
	}

	const isTruncatedRaw = extractXmlTag(xml, 'IsTruncated');
	if (isTruncatedRaw !== 'true' && isTruncatedRaw !== 'false') {
		throw new Error('S3 ListObjectsV2 response missing valid IsTruncated flag');
	}

	const objects: S3ObjectInfo[] = [];
	const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
	let match: RegExpExecArray | null;
	while ((match = contentsRegex.exec(xml)) !== null) {
		const block = match[1] ?? '';
		const key = extractXmlTag(block, 'Key');
		if (!key || key.endsWith('/')) continue;
		const etag = extractXmlTag(block, 'ETag');
		objects.push({ key, size: Number(extractXmlTag(block, 'Size')), etag });
	}

	const isTruncated = isTruncatedRaw === 'true';
	const nextContinuationToken = isTruncated
		? extractXmlTag(xml, 'NextContinuationToken')
		: undefined;
	if (isTruncated && !nextContinuationToken) {
		throw new Error('Truncated S3 ListObjectsV2 response missing NextContinuationToken');
	}

	return { objects, nextContinuationToken };
}

function lowerCaseHeaders(headers?: Record<string, string>): Record<string, string> {
	const result: Record<string, string> = {};
	if (!headers) return result;
	for (const [key, value] of Object.entries(headers)) {
		result[key.toLowerCase()] = value;
	}
	return result;
}

function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(error: unknown, method: 'GET' | 'PUT' | 'HEAD' | 'DELETE'): boolean {
	if (error instanceof S3Error) {
		return isRetryableStatus(error.statusCode);
	}
	// requestUrl cannot abort an in-flight write, so retrying a timed-out PUT/DELETE
	// risks concurrent duplicate writes racing against conditional headers.
	if (error instanceof S3TimeoutError && (method === 'PUT' || method === 'DELETE')) {
		return false;
	}
	return true;
}

export class S3Provider {
	private settings: S3SyncSettings;
	private requestFn: RequestUrlFn;
	private credentials: () => S3Credentials;
	private timeoutMs: number;
	private transferTimeoutMs: number;
	private retryBaseDelayMs: number;

	constructor(settings: S3SyncSettings, options: S3ProviderOptions) {
		this.settings = cloneSettings(settings);
		this.requestFn = options.requestFn;
		this.credentials = options.credentials;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.transferTimeoutMs = options.transferTimeoutMs ?? options.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
		this.retryBaseDelayMs = options.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;
	}

	updateSettings(settings: S3SyncSettings): void {
		this.settings = cloneSettings(settings);
	}

	private fullKey(relativeKey: string): string {
		const prefix = normalizePrefix(this.settings.prefix);
		return prefix ? `${prefix}${relativeKey}` : relativeKey;
	}

	async testConnection(): Promise<string> {
		const settings = this.settings;
		const errors = validateConnectionSettings(settings, this.credentials());
		if (errors.length > 0) {
			throw new Error(`Configuration errors: ${errors.join(', ')}`);
		}

		try {
			await this.send('HEAD', '');
			const prefix = normalizePrefix(settings.prefix);
			return prefix
				? `Connected successfully to ${settings.bucket}/${prefix}`
				: `Connected successfully to ${settings.bucket}`;
		} catch (error) {
			if (error instanceof S3Error) {
				if (error.code === 'NotFound' || error.statusCode === 404) {
					throw new Error(`Bucket "${settings.bucket}" not found`);
				}
				if (error.code === 'AccessDenied' || error.statusCode === 403) {
					throw new Error('Access denied. Check your credentials and bucket permissions.');
				}
				if (error.code === 'InvalidAccessKeyId') {
					throw new Error('Invalid Access Key ID');
				}
				if (error.code === 'SignatureDoesNotMatch') {
					throw new Error('Invalid Secret Access Key');
				}
				throw new Error(`Connection failed: ${error.message}`);
			}
			const message = error instanceof Error ? error.message : 'Unknown error';
			if (message.includes('ENOTFOUND') || message.includes('getaddrinfo')) {
				throw new Error('Could not reach S3. Check the region and your network connection.');
			}
			throw new Error(`Connection failed: ${message}`);
		}
	}

	async listObjects(): Promise<S3ObjectInfo[]> {
		const objects: S3ObjectInfo[] = [];
		const prefix = normalizePrefix(this.settings.prefix);
		let continuationToken: string | undefined;

		do {
			const query: Record<string, string> = { 'list-type': '2' };
			if (prefix) {
				query['prefix'] = prefix;
			}
			if (continuationToken) {
				query['continuation-token'] = continuationToken;
			}
			const response = await this.send('GET', '', { query });
			const xml = this.decodeText(response);
			const page = parseListObjectsXml(xml);
			objects.push(...page.objects);
			continuationToken = page.nextContinuationToken;
		} while (continuationToken);

		return objects;
	}

	/** Get content and metadata together to avoid a separate head+get race. */
	async downloadFileWithMetadata(key: string): Promise<S3DownloadResult | null> {
		try {
			const response = await this.send('GET', this.fullKey(key));
			const content = new Uint8Array(response.arrayBuffer ?? new ArrayBuffer(0));
			return { content, ...this.toS3HeadResult(response.headers) };
		} catch (error) {
			if (error instanceof S3Error && error.statusCode === 404) return null;
			throw error;
		}
	}

	async headObject(key: string): Promise<S3HeadResult | null> {
		try {
			const response = await this.send('HEAD', this.fullKey(key));
			return this.toS3HeadResult(response.headers);
		} catch (error) {
			if (error instanceof S3Error && error.statusCode === 404) return null;
			throw error;
		}
	}

	/** Upload with optional conditional headers; ETag quotes are re-added for S3. */
	async uploadFile(
		key: string,
		content: Uint8Array,
		options?: {
			ifMatch?: string;
			ifNoneMatch?: string;
			metadata?: Record<string, string>;
			payloadHash?: string;
		},
	): Promise<string> {
		const headers: Record<string, string> = {
			'content-type': contentTypeForPath(key),
		};
		const ifMatch = this.toConditionalEntityTag(options?.ifMatch);
		const ifNoneMatch = this.toConditionalEntityTag(options?.ifNoneMatch);
		if (ifMatch) headers['if-match'] = ifMatch;
		if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;

		for (const [metaKey, metaValue] of Object.entries(options?.metadata ?? {})) {
			headers[`x-amz-meta-${metaKey.toLowerCase()}`] = metaValue;
		}

		const response = await this.send('PUT', this.fullKey(key), {
			headers,
			body: content,
			payloadHash: options?.payloadHash,
		});
		const responseHeaders = lowerCaseHeaders(response.headers);
		return normalizeEntityTag(responseHeaders['etag']);
	}

	/** Server-side copy within the same bucket for fast remote renames. */
	async copyObject(
		sourceKey: string,
		destKey: string,
		options?: {
			copySourceIfMatch?: string;
			ifNoneMatch?: string;
			metadata?: Record<string, string>;
		},
	): Promise<string> {
		const encodedSource = `/${awsUriEncode(this.settings.bucket)}${encodeS3Path(this.fullKey(sourceKey))}`;
		const headers: Record<string, string> = {
			'x-amz-copy-source': encodedSource,
		};
		const sourceIfMatch = this.toConditionalEntityTag(options?.copySourceIfMatch);
		if (sourceIfMatch) headers['x-amz-copy-source-if-match'] = sourceIfMatch;
		const ifNoneMatch = this.toConditionalEntityTag(options?.ifNoneMatch);
		if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;

		if (options?.metadata) {
			headers['x-amz-metadata-directive'] = 'REPLACE';
			headers['content-type'] = contentTypeForPath(destKey);
			for (const [metaKey, metaValue] of Object.entries(options.metadata)) {
				headers[`x-amz-meta-${metaKey.toLowerCase()}`] = metaValue;
			}
		}

		const response = await this.send('PUT', this.fullKey(destKey), { headers });
		const xml = this.decodeText(response);
		// S3 CopyObject can report an internal failure as <Error> inside a 200 OK body.
		if (/<Error[\s>]/.test(xml)) {
			throw this.buildS3Error(response);
		}
		if (!/<CopyObjectResult[\s>]/.test(xml)) {
			throw new Error('Incomplete or malformed S3 CopyObject response');
		}
		const xmlEtag = extractXmlTag(xml, 'ETag');
		if (!xmlEtag) {
			throw new Error('S3 CopyObject response missing ETag');
		}
		return normalizeEntityTag(xmlEtag);
	}

	async deleteFile(key: string, ifMatch?: string): Promise<void> {
		const headers: Record<string, string> = {};
		const conditional = this.toConditionalEntityTag(ifMatch);
		if (conditional) headers['if-match'] = conditional;
		await this.send('DELETE', this.fullKey(key), { headers });
	}

	private toS3HeadResult(rawHeaders?: Record<string, string>): S3HeadResult {
		const headers = lowerCaseHeaders(rawHeaders);
		return {
			etag: normalizeEntityTag(headers['etag']),
			fingerprint: headers['x-amz-meta-obsidian-fingerprint'],
		};
	}

	private toConditionalEntityTag(etag?: string): string | undefined {
		if (!etag) return undefined;
		if (etag === '*') return etag;
		return `"${normalizeEntityTag(etag)}"`;
	}

	private buildEndpoint(key: string, region: string): { host: string; path: string } {
		const bucket = this.settings.bucket;
		const bucketError = validateBucket(bucket);
		if (bucketError) throw new Error(bucketError);
		const regionError = validateRegion(region);
		if (regionError) throw new Error(regionError);

		const dnsSuffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
		if (bucket.includes('.')) {
			const encodedKey = key ? encodeS3Path(key) : '';
			return {
				host: `s3.${region}.${dnsSuffix}`,
				path: `/${awsUriEncode(bucket)}${encodedKey || '/'}`,
			};
		}
		return {
			host: `${bucket}.s3.${region}.${dnsSuffix}`,
			path: encodeS3Path(key),
		};
	}

	private decodeText(response: HttpResponse): string {
		if (typeof response.text === 'string' && response.text.length > 0) {
			return response.text;
		}
		if (response.arrayBuffer && response.arrayBuffer.byteLength > 0) {
			return new TextDecoder().decode(response.arrayBuffer);
		}
		return '';
	}

	private async send(
		method: 'GET' | 'PUT' | 'HEAD' | 'DELETE',
		key: string,
		options?: {
			query?: Record<string, string>;
			headers?: Record<string, string>;
			body?: Uint8Array;
			payloadHash?: string;
		},
	): Promise<HttpResponse> {
		const region = this.settings.region || 'eu-central-1';
		const { host, path } = this.buildEndpoint(key, region);
		const { accessKeyId, secretAccessKey } = this.credentials();
		if (!accessKeyId || !secretAccessKey) {
			throw new Error('S3 access key ID or secret access key is not set.');
		}

		let lastError: unknown;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			try {
				const signed = await signS3Request(
					{
						method,
						host,
						path,
						query: options?.query,
						headers: options?.headers,
						body: options?.body,
						payloadHash: options?.payloadHash,
					},
					{ accessKeyId, secretAccessKey, region },
				);

				const params: HttpRequestParams = {
					url: signed.url,
					method,
					headers: signed.headers,
					throw: false,
				};
				if (signed.contentType) {
					params.contentType = signed.contentType;
				}
				if (options?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
					params.body = toArrayBuffer(options.body);
				}

				const timeoutMs = (method === 'PUT' || (method === 'GET' && key !== ''))
					? this.transferTimeoutMs
					: this.timeoutMs;
				const response = await this.requestWithTimeout(params, timeoutMs);
				if (response.status >= 200 && response.status < 300) {
					return response;
				}

				throw this.buildS3Error(response);
			} catch (error) {
				lastError = error;
				if (attempt >= MAX_ATTEMPTS || !isRetryableError(error, method)) {
					throw error;
				}
				await new Promise((resolve) =>
					setTimeout(resolve, this.retryBaseDelayMs * attempt),
				);
			}
		}

		throw lastError;
	}

	private async requestWithTimeout(
		params: HttpRequestParams,
		timeoutMs: number,
	): Promise<HttpResponse> {
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		const timeoutPromise = new Promise<never>((_, reject) => {
			timeoutId = setTimeout(() => {
				reject(new S3TimeoutError(timeoutMs));
			}, timeoutMs);
		});

		try {
			return await Promise.race([this.requestFn(params), timeoutPromise]);
		} finally {
			if (timeoutId !== undefined) {
				clearTimeout(timeoutId);
			}
		}
	}

	private buildS3Error(response: HttpResponse): S3Error {
		const text = this.decodeText(response);
		const code = extractXmlTag(text, 'Code')
			?? (response.status === 404 ? 'NotFound'
				: response.status === 403 ? 'AccessDenied'
					: response.status === 412 ? 'PreconditionFailed'
						: `HTTP_${response.status}`);
		const message = extractXmlTag(text, 'Message') ?? `${code} (HTTP ${response.status})`;
		return new S3Error(message, code, response.status);
	}
}
