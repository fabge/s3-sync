import { describe, expect, it, vi } from 'vitest';
import { readVaultFile, toArrayBuffer } from '../../src/utils/vaultFiles';
import { VaultFile, VaultLike } from '../../src/types';

describe('vaultFiles', () => {
	describe('readVaultFile', () => {
		it('reads every file as raw bytes through vault.readBinary', async () => {
			const bytes = new Uint8Array([1, 2, 3, 4]);
			const file: VaultFile = { path: 'note.md', stat: { mtime: 100, size: 4 } };
			const readBinary = vi.fn().mockResolvedValue(bytes.buffer);
			const vault = { readBinary } as unknown as VaultLike;

			const result = await readVaultFile(vault, file);

			expect(result).toBeInstanceOf(Uint8Array);
			expect(Array.from(result)).toEqual([1, 2, 3, 4]);
			expect(readBinary).toHaveBeenCalledWith(file);
		});
	});

	describe('toArrayBuffer', () => {
		it('returns the underlying ArrayBuffer without copying for a full Uint8Array', () => {
			const content = new Uint8Array([10, 20, 30]);

			const buffer = toArrayBuffer(content);

			expect(buffer).toBe(content.buffer);
			expect(buffer.byteLength).toBe(3);
			expect(Array.from(new Uint8Array(buffer))).toEqual([10, 20, 30]);
		});

		it('slices non-zero-offset subarray views into a compact copy', () => {
			const backing = new Uint8Array([0, 10, 20, 30, 99]);
			const slice = backing.subarray(1, 4);

			const buffer = toArrayBuffer(slice);

			expect(buffer).toBeInstanceOf(ArrayBuffer);
			expect(buffer).not.toBe(backing.buffer);
			expect(buffer.byteLength).toBe(3);
			expect(Array.from(new Uint8Array(buffer))).toEqual([10, 20, 30]);
		});

		it('slices zero-offset shorter subarray views into a compact copy', () => {
			const backing = new Uint8Array([10, 20, 30, 99]);
			const slice = backing.subarray(0, 3);

			const buffer = toArrayBuffer(slice);

			expect(buffer).toBeInstanceOf(ArrayBuffer);
			expect(buffer).not.toBe(backing.buffer);
			expect(buffer.byteLength).toBe(3);
			expect(Array.from(new Uint8Array(buffer))).toEqual([10, 20, 30]);
		});

		it('copies pooled Node Buffers into exact-length ArrayBuffers (including empty)', () => {
			const empty = toArrayBuffer(Buffer.alloc(0));
			expect(empty).toBeInstanceOf(ArrayBuffer);
			expect(empty.byteLength).toBe(0);

			const pooled = Buffer.from('abc');
			const buf = toArrayBuffer(pooled);
			expect(buf).toBeInstanceOf(ArrayBuffer);
			expect(buf.byteLength).toBe(3);
			expect(Array.from(new Uint8Array(buf))).toEqual([97, 98, 99]);
		});
	});
});
