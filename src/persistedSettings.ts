import { cloneSettings, DEFAULT_SETTINGS, S3SyncSettings } from './types';
import { validateHiddenPatterns } from './vault/hiddenPaths';

export interface ParsedSettings {
	settings: S3SyncSettings;
	/** One message per persisted value that was dropped. */
	warnings: string[];
}

/** data.json is user-editable, so a persisted glob list may be any shape. */
function toPatternList(name: string, value: unknown, warnings: string[]): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		warnings.push(`Dropped ${name}: expected a list of patterns.`);
		return [];
	}
	const patterns = value.filter((entry): entry is string => typeof entry === 'string');
	if (patterns.length < value.length) {
		warnings.push(`Dropped ${value.length - patterns.length} non-string pattern(s) from ${name}.`);
	}
	return patterns;
}

export function parsePersistedSettings(
	data: Partial<S3SyncSettings> | null,
	configDir: string,
): ParsedSettings {
	const warnings: string[] = [];
	const known: Partial<S3SyncSettings> = {};
	for (const [key, value] of Object.entries(data ?? {})) {
		if (key in DEFAULT_SETTINGS) {
			Object.assign(known, { [key]: value });
		} else {
			warnings.push(`Dropped unknown setting "${key}".`);
		}
	}
	const settings = cloneSettings({
		...DEFAULT_SETTINGS,
		...known,
		excludePatterns: toPatternList('excludePatterns', known.excludePatterns, warnings),
		includeHiddenPaths: toPatternList('includeHiddenPaths', known.includeHiddenPaths, warnings),
	});
	if (typeof settings.prefix !== 'string') settings.prefix = '';

	const { accepted, rejected } = validateHiddenPatterns(settings.includeHiddenPaths, configDir);
	settings.includeHiddenPaths = accepted;
	for (const { pattern, reason } of rejected) {
		warnings.push(`Dropped hidden path "${pattern}": ${reason}`);
	}

	return { settings, warnings };
}
