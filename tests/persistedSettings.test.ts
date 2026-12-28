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

	it('drops unknown keys such as plaintext credentials', () => {
		const { settings, warnings } = parsePersistedSettings(
			{ bucket: 'my-bucket', secretAccessKey: 'plaintext' } as Partial<typeof DEFAULT_SETTINGS>,
			'.obsidian',
		);

		expect(settings).toEqual({ ...DEFAULT_SETTINGS, bucket: 'my-bucket' });
		expect(warnings).toEqual(['Dropped unknown setting "secretAccessKey".']);
	});
});
