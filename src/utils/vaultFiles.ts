/** Sync I/O always uses raw bytes so no encoding round-trip can corrupt files. */

import { VaultFile, VaultLike } from '../types';

export async function readVaultFile(vault: VaultLike, file: VaultFile): Promise<Uint8Array> {
    return new Uint8Array(await vault.readBinary(file));
}

/**
 * Return an exact, zero-offset `ArrayBuffer` for a `Uint8Array` view. Reuses
 * `.buffer` directly when the view already spans the full `ArrayBuffer`, and
 * copies via `new Uint8Array(content)` for partial, shared, or Node `Buffer`
 * views (whose `.slice()` aliases the pooled slab rather than copying) so APIs
 * like S3 `PutObject` never send unexpected extra bytes.
 */
export function toArrayBuffer(content: Uint8Array): ArrayBuffer {
    if (
        content.buffer instanceof ArrayBuffer
        && content.byteOffset === 0
        && content.byteLength === content.buffer.byteLength
    ) {
        return content.buffer;
    }
    return new Uint8Array(content).buffer;
}
