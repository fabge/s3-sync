/** Browser-safe path helpers with canonical NFC Unicode normalization. */

/** Normalize slashes and Unicode composition (macOS/iOS NFD -> NFC). */
export function normalizePath(path: string): string {
	return path.replace(/\\/g, '/').normalize('NFC');
}

/** Normalized path segments; the one place backslash and NFC handling lives. */
export function pathSegments(path: string): string[] {
	return normalizePath(path).split('/');
}

/**
 * Normalize an optional S3 bucket prefix.
 * Returns `''` for empty/root, or `'segment/.../'` with a single trailing slash.
 */
export function normalizePrefix(prefix: string): string {
	const cleaned = normalizePath(prefix).trim().replace(/^\/+|\/+$/g, '');
	return cleaned ? `${cleaned}/` : '';
}

const globRegexCache = new Map<string, RegExp>();

/** `*` matches within a path segment; `**` matches across segments, and `**\/` also matches no segment. */
function matchGlob(path: string, rawPattern: string): boolean {
	const normalized = normalizePath(path);
	const pattern = normalizePath(rawPattern);

	let regex = globRegexCache.get(pattern);
	if (!regex) {
		const regexPattern = pattern
			.replace(/(^|\/)\*\*\//g, '$1<<<GLOBSTAR_DIR>>>')
			.replace(/\*\*/g, '<<<GLOBSTAR>>>')
			.replace(/\*/g, '<<<STAR>>>')
			.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
			.replace(/<<<STAR>>>/g, '[^/]*')
			.replace(/<<<GLOBSTAR_DIR>>>/g, '(?:.*/)?')
			.replace(/<<<GLOBSTAR>>>/g, '.*');
		regex = new RegExp(`^${regexPattern}$`);
		globRegexCache.set(pattern, regex);
	}

	return regex.test(normalized);
}

export function matchesAnyGlob(path: string, patterns: string[]): boolean {
	return patterns.some((pattern) => matchGlob(path, pattern));
}

/**
 * Obsidian's vault index never surfaces dot-prefixed files or folders. Such
 * paths only sync when explicitly allowlisted, and are then read and written
 * through the vault adapter instead of the index-backed vault API.
 */
export function isHiddenPath(path: string): boolean {
	return pathSegments(path).some((segment) => segment.startsWith('.'));
}

/**
 * Convert an S3 object key (optionally under `prefix`) into a safe canonical
 * NFC vault path, or `null` if it is outside the prefix or unsafe.
 */
export function remoteToLocal(remoteKey: string, prefix = ''): string | null {
	if (remoteKey.includes('\\')) return null;

	const normalizedPrefix = normalizePrefix(prefix);
	const normalizedKey = remoteKey.normalize('NFC');
	let relative = normalizedKey;
	if (normalizedPrefix) {
		if (!normalizedKey.startsWith(normalizedPrefix)) return null;
		relative = normalizedKey.slice(normalizedPrefix.length);
	}

	if (!relative) return null;
	const segments = relative.split('/');
	return segments.some((segment) => segment === '' || segment === '.' || segment === '..')
		? null
		: relative;
}

const MIME_BY_EXT: Record<string, string> = {
	md: 'text/markdown; charset=utf-8',
	txt: 'text/plain; charset=utf-8',
	json: 'application/json; charset=utf-8',
	canvas: 'application/json; charset=utf-8',
	css: 'text/css; charset=utf-8',
	html: 'text/html; charset=utf-8',
	csv: 'text/csv; charset=utf-8',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	svg: 'image/svg+xml',
	pdf: 'application/pdf',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	wav: 'audio/wav',
	mp4: 'video/mp4',
};

export function contentTypeForPath(path: string): string {
	const dot = path.lastIndexOf('.');
	if (dot < 0) return 'application/octet-stream';
	const ext = path.slice(dot + 1).toLowerCase();
	return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}
