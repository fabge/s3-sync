import { sha256, toHex } from './sha256';

/** SHA-256 content fingerprint, prefixed `sha256:`, used as the authoritative content identity. */
export async function fingerprint(content: Uint8Array): Promise<string> {
	return `sha256:${toHex(await sha256(content))}`;
}
