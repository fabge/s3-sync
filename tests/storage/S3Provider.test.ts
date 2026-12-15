jest.mock('obsidian');

import { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { S3Provider } from '../../src/storage/S3Provider';
import { DEFAULT_SETTINGS, S3SyncSettings } from '../../src/types';

function createSettings(overrides: Partial<S3SyncSettings> = {}): S3SyncSettings {
	return {
		...DEFAULT_SETTINGS,
		region: 'eu-central-1',
		bucket: 'test-bucket',
		accessKeyId: 'test-access-key',
		secretAccessKey: 'test-secret-key',
		...overrides,
	};
}

function makeResponse(
	status: number,
	options: { headers?: Record<string, string>; text?: string; body?: Uint8Array } = {},
): RequestUrlResponse {
	const bytes = options.body ?? new TextEncoder().encode(options.text ?? '');
	return {
		status,
		headers: options.headers ?? {},
		arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
		text: options.text ?? '',
		json: null,
	};
}

describe('S3Provider', () => {
	it('quotes If-Match ETags and passes metadata for conditional uploads', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(200, { headers: { ETag: '"returned-etag"' } }));
		const provider = new S3Provider(createSettings(), { requestFn });

		const etag = await provider.uploadFile('vault/test.md', new Uint8Array([1, 2, 3]), {
			ifMatch: 'abc123',
			ifNoneMatch: '*',
			metadata: { 'obsidian-fingerprint': 'sha256:deadbeef' },
		});

		const call = requestFn.mock.calls[0]![0];
		expect(call.method).toBe('PUT');
		expect(call.url).toBe('https://test-bucket.s3.eu-central-1.amazonaws.com/vault/test.md');
		expect(call.contentType).toBe('application/octet-stream');
		expect(call.headers?.['if-match']).toBe('"abc123"');
		expect(call.headers?.['if-none-match']).toBe('*');
		expect(call.headers?.['x-amz-meta-obsidian-fingerprint']).toBe('sha256:deadbeef');
		expect(etag).toBe('returned-etag');
	});

	it('preserves already quoted conditional ETags and normalizes weak ETags', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(200, { headers: { etag: 'W/"returned-etag"' } }));
		const provider = new S3Provider(createSettings(), { requestFn });

		const etag = await provider.uploadFile('vault/test.md', new Uint8Array([1]), {
			ifMatch: 'W/"abc123"',
		});

		expect(requestFn.mock.calls[0]![0].headers?.['if-match']).toBe('"abc123"');
		expect(etag).toBe('returned-etag');
	});

	it('paginates ListObjectsV2, decodes XML entities, and ignores folder markers', async () => {
		const page1 = `<?xml version="1.0" encoding="UTF-8"?>
			<ListBucketResult>
				<IsTruncated>true</IsTruncated>
				<NextContinuationToken>tok+1/2=</NextContinuationToken>
				<Contents><Key>notes/</Key><ETag>"dir"</ETag></Contents>
				<Contents><Key>notes/a &amp; b.md</Key><ETag>&quot;etag1&quot;</ETag></Contents>
			</ListBucketResult>`;
		const page2 = `<?xml version="1.0" encoding="UTF-8"?>
			<ListBucketResult>
				<IsTruncated>false</IsTruncated>
				<Contents><Key>notes/c.md</Key><ETag>"etag2"</ETag></Contents>
			</ListBucketResult>`;

		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValueOnce(makeResponse(200, { text: page1 }))
			.mockResolvedValueOnce(makeResponse(200, { text: page2 }));
		const provider = new S3Provider(createSettings(), { requestFn });

		const objects = await provider.listObjects();

		expect(objects).toEqual([
			{ key: 'notes/a & b.md', etag: '"etag1"' },
			{ key: 'notes/c.md', etag: '"etag2"' },
		]);
		expect(requestFn).toHaveBeenCalledTimes(2);
		expect(requestFn.mock.calls[1]![0].url).toContain('continuation-token=tok%2B1%2F2%3D');
	});

	it('passes If-Match for conditional deletes', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(204));
		const provider = new S3Provider(createSettings(), { requestFn });

		await provider.deleteFile('vault/test.md', 'abc123');

		const call = requestFn.mock.calls[0]![0];
		expect(call.method).toBe('DELETE');
		expect(call.headers?.['if-match']).toBe('"abc123"');
	});

	it('returns null on 404 for headObject and downloadFileWithMetadata', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(404, { text: '<Error><Code>NoSuchKey</Code><Message>Missing</Message></Error>' }));
		const provider = new S3Provider(createSettings(), { requestFn });

		await expect(provider.headObject('missing.md')).resolves.toBeNull();
		await expect(provider.downloadFileWithMetadata('missing.md')).resolves.toBeNull();
	});

	it('uses path-style URLs for dotted bucket names', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(200));
		const provider = new S3Provider(createSettings({ bucket: 'my.dotted.bucket' }), { requestFn });

		await provider.testConnection();

		expect(requestFn.mock.calls[0]![0].url).toBe('https://s3.eu-central-1.amazonaws.com/my.dotted.bucket/');
	});

	it('retries transient 503 responses and succeeds', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValueOnce(makeResponse(503, { text: '<Error><Code>SlowDown</Code></Error>' }))
			.mockResolvedValueOnce(makeResponse(200));
		const provider = new S3Provider(createSettings(), { requestFn, retryBaseDelayMs: 1 });

		await expect(provider.testConnection()).resolves.toBe('Connected successfully to test-bucket');
		expect(requestFn).toHaveBeenCalledTimes(2);
	});

	it('times out stalled requests instead of hanging forever', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockImplementation(() => new Promise(() => undefined));
		const provider = new S3Provider(createSettings(), { requestFn, timeoutMs: 25, retryBaseDelayMs: 1 });

		await expect(provider.headObject('stuck.md')).rejects.toThrow(/timed out/i);
	});

	it('does not retry timed-out PUT uploads', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockImplementation(() => new Promise(() => undefined));
		const provider = new S3Provider(createSettings(), { requestFn, transferTimeoutMs: 25, retryBaseDelayMs: 1 });

		await expect(provider.uploadFile('a.md', new Uint8Array([1]))).rejects.toThrow(/timed out/i);
		expect(requestFn).toHaveBeenCalledTimes(1);
	});

	it.each([
		['truncated root tag', '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a.md</Key></Contents>'],
		['missing IsTruncated', '<ListBucketResult><Contents><Key>a.md</Key></Contents></ListBucketResult>'],
		['truncated without token', '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a.md</Key></Contents></ListBucketResult>'],
	])('rejects incomplete ListObjectsV2 XML (%s)', async (_label, xml) => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(200, { text: xml }));
		const provider = new S3Provider(createSettings(), { requestFn });

		await expect(provider.listObjects()).rejects.toThrow(/ListObjectsV2/i);
	});

	it('rejects invalid bucket and region hostname components', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>();
		const badRegion = new S3Provider(createSettings({ region: 'eu-central-1.evil.com/#' }), { requestFn });
		const badBucket = new S3Provider(createSettings({ bucket: 'bucket@evil.com' }), { requestFn });

		await expect(badRegion.listObjects()).rejects.toThrow(/Invalid AWS region/i);
		await expect(badBucket.listObjects()).rejects.toThrow(/Invalid bucket name/i);
		expect(requestFn).not.toHaveBeenCalled();
	});

	it('uses amazonaws.com.cn for China regions', async () => {
		const requestFn = jest.fn<Promise<RequestUrlResponse>, [RequestUrlParam]>()
			.mockResolvedValue(makeResponse(200));
		const provider = new S3Provider(createSettings({ region: 'cn-north-1' }), { requestFn });

		await provider.testConnection();

		expect(requestFn.mock.calls[0]![0].url).toBe('https://test-bucket.s3.cn-north-1.amazonaws.com.cn/');
	});
});
