/**
 * SHA-256 and HMAC-SHA256 with WebCrypto fast path and a pure-JS fallback for
 * environments where `crypto.subtle` is unavailable (such as non-secure mobile
 * WebViews).
 */

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const H0 = new Uint32Array([
	0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
	0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x: number, n: number): number {
	return (x >>> n) | (x << (32 - n));
}

export function sha256Js(data: Uint8Array): Uint8Array {
	const bitLen = data.byteLength * 8;
	const paddedLen = ((data.byteLength + 9 + 63) >> 6) << 6;
	const padded = new Uint8Array(paddedLen);
	padded.set(data);
	padded[data.byteLength] = 0x80;

	const view = new DataView(padded.buffer);
	// Write 64-bit big-endian bit length (safe up to 2^53 bits ≈ 1 PB).
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = H0[0]!;
	let h1 = H0[1]!;
	let h2 = H0[2]!;
	let h3 = H0[3]!;
	let h4 = H0[4]!;
	let h5 = H0[5]!;
	let h6 = H0[6]!;
	let h7 = H0[7]!;

	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i++) {
			const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
			const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i++) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
			const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	const out = new Uint8Array(32);
	const outView = new DataView(out.buffer);
	outView.setUint32(0, h0, false);
	outView.setUint32(4, h1, false);
	outView.setUint32(8, h2, false);
	outView.setUint32(12, h3, false);
	outView.setUint32(16, h4, false);
	outView.setUint32(20, h5, false);
	outView.setUint32(24, h6, false);
	outView.setUint32(28, h7, false);
	return out;
}

export function hmacSha256Js(key: Uint8Array, data: Uint8Array): Uint8Array {
	const blockSize = 64;
	const k = key.byteLength > blockSize ? sha256Js(key) : key;
	const oKeyPad = new Uint8Array(blockSize);
	const iKeyPad = new Uint8Array(blockSize);
	oKeyPad.fill(0x5c);
	iKeyPad.fill(0x36);
	for (let i = 0; i < k.byteLength; i++) {
		oKeyPad[i] = oKeyPad[i]! ^ k[i]!;
		iKeyPad[i] = iKeyPad[i]! ^ k[i]!;
	}

	const inner = new Uint8Array(blockSize + data.byteLength);
	inner.set(iKeyPad, 0);
	inner.set(data, blockSize);
	const innerHash = sha256Js(inner);

	const outer = new Uint8Array(blockSize + innerHash.byteLength);
	outer.set(oKeyPad, 0);
	outer.set(innerHash, blockSize);
	return sha256Js(outer);
}

function hasSubtleCrypto(): boolean {
	return typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function';
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
	if (hasSubtleCrypto()) {
		const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		return new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
	}
	return sha256Js(data);
}

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
	if (hasSubtleCrypto()) {
		const keyCopy = key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength);
		const dataCopy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		const cryptoKey = await crypto.subtle.importKey(
			'raw',
			keyCopy,
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		);
		return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, dataCopy));
	}
	return hmacSha256Js(key, data);
}

export function toHex(bytes: Uint8Array): string {
	let hex = '';
	for (let i = 0; i < bytes.byteLength; i++) {
		hex += bytes[i]!.toString(16).padStart(2, '0');
	}
	return hex;
}

export function generateUuid(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	const bytes = new Uint8Array(16);
	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = toHex(bytes);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
