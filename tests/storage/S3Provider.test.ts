import { describe, expect, it, vi } from 'vitest';
import { HttpRequestParams, HttpResponse, S3Provider } from '../../src/storage/S3Provider';
import { DEFAULT_SETTINGS, S3Credentials, S3SyncSettings } from '../../src/types';
import { sha256, toHex } from '../../src/utils/sha256';

function createSettings(overrides: Partial<S3SyncSettings> = {}): S3SyncSettings {
	return {
		...DEFAULT_SETTINGS,
		region: 'eu-central-1',
		bucket: 'test-bucket',
		...overrides,
	};
}

const credentials = (): S3Credentials => ({ accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' });

function makeResponse(
	status: number,
	options: { headers?: Record<string, string>; text?: string; body?: Uint8Array } = {},
): HttpResponse {
	const bytes = options.body ?? new TextEncoder().encode(options.text ?? '');
	return {
		status,
		headers: options.headers ?? {},
		arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
		text: options.text ?? '',
	};
}

describe('S3Provider', () => {
	it('refuses to send requests without credentials', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>();
		const provider = new S3Provider(createSettings(), {
			requestFn,
			credentials: () => ({ accessKeyId: '', secretAccessKey: '' }),
		});

		await expect(provider.listObjects()).rejects.toThrow('S3 access key ID or secret access key is not set.');
		expect(requestFn).not.toHaveBeenCalled();
	});

	it('quotes If-Match ETags and passes metadata for conditional uploads', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200, { headers: { ETag: '"returned-etag"' } }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		const etag = await provider.uploadFile('vault/test.md', new Uint8Array([1, 2, 3]), {
			ifMatch: 'abc123',
			ifNoneMatch: '*',
			metadata: { 'obsidian-fingerprint': 'sha256:deadbeef' },
		});

		const call = requestFn.mock.calls[0]![0];
		expect(call.method).toBe('PUT');
		expect(call.url).toBe('https://test-bucket.s3.eu-central-1.amazonaws.com/vault/test.md');
		expect(call.contentType).toBe('text/markdown; charset=utf-8');
		expect(call.headers?.['if-match']).toBe('"abc123"');
		expect(call.headers?.['if-none-match']).toBe('*');
		expect(call.headers?.['x-amz-meta-obsidian-fingerprint']).toBe('sha256:deadbeef');
		expect(etag).toBe('returned-etag');
	});

	it('preserves already quoted conditional ETags and normalizes weak ETags', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200, { headers: { etag: 'W/"returned-etag"' } }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		const etag = await provider.uploadFile('vault/test.md', new Uint8Array([1]), {
			ifMatch: 'W/"abc123"',
		});

		expect(requestFn.mock.calls[0]![0].headers?.['if-match']).toBe('"abc123"');
		expect(etag).toBe('returned-etag');
	});

	it('threads precomputed payloadHash into SigV4 signing without re-hashing the upload body', async () => {
		const body = new TextEncoder().encode('upload payload');
		const payloadHash = toHex(await sha256(body));
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200, { headers: { ETag: '"etag-1"' } }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		vi.useFakeTimers();
		const digestSpy = vi.spyOn(crypto.subtle, 'digest');
		try {
			vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
			await provider.uploadFile('vault/test.md', body);
			expect(digestSpy).toHaveBeenCalledTimes(2);

			digestSpy.mockClear();
			await provider.uploadFile('vault/test.md', body, { payloadHash });
			expect(digestSpy).toHaveBeenCalledTimes(1);

			expect(requestFn.mock.calls[1]![0].headers).toEqual(requestFn.mock.calls[0]![0].headers);
			expect(requestFn.mock.calls[1]![0].headers?.['x-amz-content-sha256']).toBe(payloadHash);
		} finally {
			digestSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it('paginates ListObjectsV2, decodes XML entities, and ignores folder markers', async () => {
		const page1 = `<?xml version="1.0" encoding="UTF-8"?>
			<ListBucketResult>
				<IsTruncated>true</IsTruncated>
				<NextContinuationToken>tok+1/2=</NextContinuationToken>
				<Contents><Key>notes/</Key><ETag>"dir"</ETag></Contents>
				<Contents><Key>notes/a &amp; b.md</Key><Size>12</Size><ETag>&quot;etag1&quot;</ETag></Contents>
			</ListBucketResult>`;
		const page2 = `<?xml version="1.0" encoding="UTF-8"?>
			<ListBucketResult>
				<IsTruncated>false</IsTruncated>
				<Contents><Key>notes/c.md</Key><Size>0</Size><ETag>"etag2"</ETag></Contents>
			</ListBucketResult>`;

		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValueOnce(makeResponse(200, { text: page1 }))
			.mockResolvedValueOnce(makeResponse(200, { text: page2 }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		const objects = await provider.listObjects();

		expect(objects).toEqual([
			{ key: 'notes/a & b.md', size: 12, etag: '"etag1"' },
			{ key: 'notes/c.md', size: 0, etag: '"etag2"' },
		]);
		expect(requestFn).toHaveBeenCalledTimes(2);
		expect(requestFn.mock.calls[1]![0].url).toContain('continuation-token=tok%2B1%2F2%3D');
	});

	it('passes If-Match for conditional deletes', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(204));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		await provider.deleteFile('vault/test.md', 'abc123');

		const call = requestFn.mock.calls[0]![0];
		expect(call.method).toBe('DELETE');
		expect(call.headers?.['if-match']).toBe('"abc123"');
	});

	it('returns null on 404 for headObject and downloadFileWithMetadata', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(404, { text: '<Error><Code>NoSuchKey</Code><Message>Missing</Message></Error>' }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		await expect(provider.headObject('missing.md')).resolves.toBeNull();
		await expect(provider.downloadFileWithMetadata('missing.md')).resolves.toBeNull();
	});

	it('uses path-style URLs for dotted bucket names', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200));
		const provider = new S3Provider(createSettings({ bucket: 'my.dotted.bucket' }), { credentials, requestFn });

		await provider.testConnection();

		expect(requestFn.mock.calls[0]![0].url).toBe('https://s3.eu-central-1.amazonaws.com/my.dotted.bucket/');
	});

	it('retries transient 503 responses and succeeds', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValueOnce(makeResponse(503, { text: '<Error><Code>SlowDown</Code></Error>' }))
			.mockResolvedValueOnce(makeResponse(200));
		const provider = new S3Provider(createSettings(), { credentials, requestFn, retryBaseDelayMs: 1 });

		await expect(provider.testConnection()).resolves.toBe('Connected successfully to test-bucket');
		expect(requestFn).toHaveBeenCalledTimes(2);
	});

	it('times out stalled requests instead of hanging forever', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockImplementation(() => new Promise(() => undefined));
		const provider = new S3Provider(createSettings(), { credentials, requestFn, timeoutMs: 25, retryBaseDelayMs: 1 });

		await expect(provider.headObject('stuck.md')).rejects.toThrow(/timed out/i);
	});

	it('does not retry timed-out PUT uploads', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockImplementation(() => new Promise(() => undefined));
		const provider = new S3Provider(createSettings(), { credentials, requestFn, transferTimeoutMs: 25, retryBaseDelayMs: 1 });

		await expect(provider.uploadFile('a.md', new Uint8Array([1]))).rejects.toThrow(/timed out/i);
		expect(requestFn).toHaveBeenCalledTimes(1);
	});

	it.each([
		['truncated root tag', '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a.md</Key></Contents>'],
		['missing IsTruncated', '<ListBucketResult><Contents><Key>a.md</Key></Contents></ListBucketResult>'],
		['truncated without token', '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a.md</Key></Contents></ListBucketResult>'],
	])('rejects incomplete ListObjectsV2 XML (%s)', async (_label, xml) => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200, { text: xml }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		await expect(provider.listObjects()).rejects.toThrow(/ListObjectsV2/i);
	});

	it('rejects invalid bucket and region hostname components', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>();
		const badRegion = new S3Provider(createSettings({ region: 'eu-central-1.evil.com/#' }), { credentials, requestFn });
		const badBucket = new S3Provider(createSettings({ bucket: 'bucket@evil.com' }), { credentials, requestFn });

		await expect(badRegion.listObjects()).rejects.toThrow(/Invalid AWS region/i);
		await expect(badBucket.listObjects()).rejects.toThrow(/Invalid bucket name/i);
		expect(requestFn).not.toHaveBeenCalled();
	});

	it('uses amazonaws.com.cn for China regions', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200));
		const provider = new S3Provider(createSettings({ region: 'cn-north-1' }), { credentials, requestFn });

		await provider.testConnection();

		expect(requestFn.mock.calls[0]![0].url).toBe('https://test-bucket.s3.cn-north-1.amazonaws.com.cn/');
	});

	it('scopes listObjects and object operations to the configured prefix', async () => {
		const listXml = '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>notes/a.md</Key><Size>1</Size><ETag>"e1"</ETag></Contents></ListBucketResult>';
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValueOnce(makeResponse(200, { text: listXml }))
			.mockResolvedValueOnce(makeResponse(200, { headers: { ETag: '"e2"' } }));
		const provider = new S3Provider(createSettings({ prefix: '/notes/' }), { credentials, requestFn });

		await provider.listObjects();
		await provider.uploadFile('a.md', new Uint8Array([1]));

		expect(requestFn.mock.calls[0]![0].url).toContain('prefix=notes%2F');
		expect(requestFn.mock.calls[1]![0].url).toBe('https://test-bucket.s3.eu-central-1.amazonaws.com/notes/a.md');
	});

	it('copies objects server-side with conditional headers and metadata', async () => {
		const copyXml = '<CopyObjectResult><ETag>"copied-etag"</ETag></CopyObjectResult>';
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200, { text: copyXml }));
		const provider = new S3Provider(createSettings({ prefix: 'vault' }), { credentials, requestFn });

		const etag = await provider.copyObject('old.md', 'new.md', {
			copySourceIfMatch: 'src-etag',
			ifNoneMatch: '*',
			metadata: { 'obsidian-fingerprint': 'sha256:abc' },
		});

		const call = requestFn.mock.calls[0]![0];
		expect(call.method).toBe('PUT');
		expect(call.url).toBe('https://test-bucket.s3.eu-central-1.amazonaws.com/vault/new.md');
		expect(call.headers?.['x-amz-copy-source']).toBe('/test-bucket/vault/old.md');
		expect(call.headers?.['x-amz-copy-source-if-match']).toBe('"src-etag"');
		expect(call.headers?.['if-none-match']).toBe('*');
		expect(call.headers?.['x-amz-metadata-directive']).toBe('REPLACE');
		expect(call.headers?.['x-amz-meta-obsidian-fingerprint']).toBe('sha256:abc');
		expect(etag).toBe('copied-etag');
	});

	it('rejects S3 CopyObject 200 OK responses containing an XML Error body', async () => {
		const errorXml = '<?xml version="1.0"?><Error><Code>InternalError</Code><Message>Copy failed</Message></Error>';
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValue(makeResponse(200, { text: errorXml }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		await expect(provider.copyObject('old.md', 'new.md')).rejects.toThrow(/Copy failed/);
	});

	it('rejects malformed CopyObject responses missing CopyObjectResult or ETag', async () => {
		const requestFn = vi.fn<(...args: [HttpRequestParams]) => Promise<HttpResponse>>()
			.mockResolvedValueOnce(makeResponse(200, { text: '<CopyObjectResult></CopyObjectResult>' }))
			.mockResolvedValueOnce(makeResponse(200, { text: '' }));
		const provider = new S3Provider(createSettings(), { credentials, requestFn });

		await expect(provider.copyObject('old.md', 'new.md')).rejects.toThrow(/missing ETag/i);
		await expect(provider.copyObject('old.md', 'new.md')).rejects.toThrow(/CopyObject/i);
	});
});
