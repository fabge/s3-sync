import { describe, expect, it } from 'vitest';
import nodeCrypto from 'crypto';
import { hmacSha256, hmacSha256Js, sha256, sha256Js, toHex } from '../../src/utils/sha256';

function nodeSha256Hex(input: Uint8Array): string {
	return nodeCrypto.createHash('sha256').update(input).digest('hex');
}

function nodeHmacSha256Hex(key: Uint8Array, input: Uint8Array): string {
	return nodeCrypto.createHmac('sha256', key).update(input).digest('hex');
}

describe('sha256 / hmacSha256', () => {
	const enc = new TextEncoder();

	it.each([
		['empty', new Uint8Array(0)],
		['short ascii', enc.encode('hello world')],
		['55 bytes (boundary)', enc.encode('a'.repeat(55))],
		['56 bytes (boundary)', enc.encode('a'.repeat(56))],
		['64 bytes (exact block)', enc.encode('a'.repeat(64))],
		['128 bytes (two exact blocks)', enc.encode('a'.repeat(128))],
		['multi-block utf8', enc.encode('Obsidian S3 Sync — üöä 🚀 '.repeat(25))],
	])('sha256Js matches Node crypto for %s', (_label, data) => {
		expect(toHex(sha256Js(data))).toBe(nodeSha256Hex(data));
	});

	it.each([
		['short slice', 7, 14],
		['exact-block slice', 5, 69],
		['multi-block slice with 56-byte tail', 11, 11 + 120],
		['multi-block slice', 9, 9 + 140],
	])('sha256Js matches Node crypto for non-zero-offset %s', (_label, start, end) => {
		const backing = new Uint8Array(200);
		for (let i = 0; i < backing.byteLength; i++) {
			backing[i] = (i * 31 + 17) & 0xff;
		}
		const slice = backing.subarray(start, end);
		expect(slice.byteOffset).toBe(start);
		expect(toHex(sha256Js(slice))).toBe(nodeSha256Hex(slice));
	});

	it('sha256 async matches Node crypto for sliced Uint8Array views', async () => {
		const backing = enc.encode('prefix-payload-suffix');
		const slice = backing.subarray(7, 14);
		expect(toHex(await sha256(slice))).toBe(nodeSha256Hex(enc.encode('payload')));
	});

	it('hmacSha256Js matches Node crypto for short and >64-byte keys', () => {
		const data = enc.encode('The quick brown fox jumps over the lazy dog');
		const shortKey = enc.encode('secret');
		const longKey = enc.encode('k'.repeat(100));

		expect(toHex(hmacSha256Js(shortKey, data))).toBe(nodeHmacSha256Hex(shortKey, data));
		expect(toHex(hmacSha256Js(longKey, data))).toBe(nodeHmacSha256Hex(longKey, data));
	});

	it('hmacSha256 async matches Node crypto', async () => {
		const key = enc.encode('AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY');
		const data = enc.encode('20130524');
		expect(toHex(await hmacSha256(key, data))).toBe(nodeHmacSha256Hex(key, data));
	});

	it('falls back to pure-JS implementation when crypto.subtle is unavailable', async () => {
		const originalCrypto = globalThis.crypto;
		Object.defineProperty(globalThis, 'crypto', {
			value: { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) },
			configurable: true,
		});
		try {
			const data = enc.encode('ios non-secure context test');
			expect(toHex(await sha256(data))).toBe(nodeSha256Hex(data));
			expect(toHex(await hmacSha256(enc.encode('key'), data))).toBe(nodeHmacSha256Hex(enc.encode('key'), data));
		} finally {
			Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
		}
	});
});
