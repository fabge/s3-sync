import { describe, expect, it } from 'vitest';
import { parsePersistedSettings } from '../src/persistedSettings';
import { DEFAULT_SETTINGS } from '../src/types';

describe('parsePersistedSettings', () => {
	it('returns the defaults for a missing data.json', () => {
		expect(parsePersistedSettings(null, '.obsidian')).toEqual({ settings: DEFAULT_SETTINGS, warnings: [] });
	});

	it('keeps valid patterns and warns about each dropped one', () => {
		const { settings, warnings } = parsePersistedSettings({
			bucket: 'my-bucket',
			excludePatterns: ['tmp/**', 7] as string[],
			includeHiddenPaths: ['.claude/**', '../escape/**', '.obsidian/**'],
		}, '.obsidian');

		expect(settings.bucket).toBe('my-bucket');
		expect(settings.excludePatterns).toEqual(['tmp/**']);
		expect(settings.includeHiddenPaths).toEqual(['.claude/**']);
		expect(warnings).toHaveLength(3);
	});
});
