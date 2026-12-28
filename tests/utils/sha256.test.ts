import { describe, expect, it } from 'vitest';
import nodeCrypto from 'crypto';
import { hmacSha256, sha256, toHex } from '../../src/utils/sha256';

function nodeSha256Hex(input: Uint8Array): string {
	return nodeCrypto.createHash('sha256').update(input).digest('hex');
}

function nodeHmacSha256Hex(key: Uint8Array, input: Uint8Array): string {
	return nodeCrypto.createHmac('sha256', key).update(input).digest('hex');
}

describe('sha256 / hmacSha256', () => {
	const enc = new TextEncoder();

	it('hashes only the viewed bytes of a sliced Uint8Array', async () => {
		const backing = enc.encode('prefix-payload-suffix');
		const slice = backing.subarray(7, 14);
		expect(toHex(await sha256(slice))).toBe(nodeSha256Hex(enc.encode('payload')));
	});

	it('hmacSha256 matches Node crypto', async () => {
		const key = enc.encode('AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY');
		const data = enc.encode('20130524');
		expect(toHex(await hmacSha256(key, data))).toBe(nodeHmacSha256Hex(key, data));
	});
});
