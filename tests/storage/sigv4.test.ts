import { describe, expect, it, vi } from 'vitest';
import { awsUriEncode, encodeS3Path, signS3Request } from '../../src/storage/sigv4';
import { sha256, toHex } from '../../src/utils/sha256';

describe('sigv4', () => {
	it('encodes RFC 3986 reserved characters including !\'()*', () => {
		expect(awsUriEncode("a!b'c(d)e*f g")).toBe('a%21b%27c%28d%29e%2Af%20g');
	});

	it('encodes S3 object keys while preserving path slashes', () => {
		expect(encodeS3Path('')).toBe('/');
		expect(encodeS3Path("notes/my note (1)!.md")).toBe('/notes/my%20note%20%281%29%21.md');
	});

	it('matches AWS official SigV4 GET Object test vector', async () => {
		// From https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
		const signed = await signS3Request(
			{
				method: 'GET',
				host: 'examplebucket.s3.amazonaws.com',
				path: '/test.txt',
				headers: {
					range: 'bytes=0-9',
				},
				date: new Date('2013-05-24T00:00:00Z'),
			},
			{
				accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
				secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
				region: 'us-east-1',
			},
		);

		expect(signed.url).toBe('https://examplebucket.s3.amazonaws.com/test.txt');
		expect(signed.headers['authorization']).toBe(
			'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
			+ 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, '
			+ 'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
		);
		expect(signed.headers['host']).toBeUndefined();
	});

	it('separates content-type into contentType while keeping it in SignedHeaders', async () => {
		const body = new TextEncoder().encode('hello');
		const signed = await signS3Request(
			{
				method: 'PUT',
				host: 'my-bucket.s3.eu-central-1.amazonaws.com',
				path: '/notes/a.md',
				headers: {
					'content-type': 'application/octet-stream',
					'x-amz-meta-obsidian-fingerprint': 'sha256:abc',
				},
				body,
				date: new Date('2026-01-01T12:00:00Z'),
			},
			{
				accessKeyId: 'AKIAEXAMPLE',
				secretAccessKey: 'SECRETEXAMPLE',
				region: 'eu-central-1',
			},
		);

		expect(signed.contentType).toBe('application/octet-stream');
		expect(signed.headers['content-type']).toBeUndefined();
		expect(signed.headers['authorization']).toContain(
			'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-obsidian-fingerprint',
		);
	});

	it('reuses a precomputed payloadHash to produce an identical signature without re-hashing body', async () => {
		const body = new TextEncoder().encode('precomputed upload body');
		const payloadHash = toHex(await sha256(body));
		const baseInput = {
			method: 'PUT' as const,
			host: 'my-bucket.s3.eu-central-1.amazonaws.com',
			path: '/notes/a.md',
			headers: { 'content-type': 'text/markdown; charset=utf-8' },
			body,
			date: new Date('2026-01-01T12:00:00Z'),
		};
		const credentials = {
			accessKeyId: 'AKIAEXAMPLE',
			secretAccessKey: 'SECRETEXAMPLE',
			region: 'eu-central-1',
		};

		const digestSpy = vi.spyOn(crypto.subtle, 'digest');
		try {
			const computed = await signS3Request(baseInput, credentials);
			expect(digestSpy).toHaveBeenCalledTimes(2);

			digestSpy.mockClear();
			const reused = await signS3Request({ ...baseInput, payloadHash }, credentials);
			expect(digestSpy).toHaveBeenCalledTimes(1);
			expect(reused).toEqual(computed);
		} finally {
			digestSpy.mockRestore();
		}
	});
});
