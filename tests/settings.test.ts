import { describe, expect, it, vi } from 'vitest';
import type { SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
import type S3SyncPlugin from '../src/main';
import { S3SyncSettingTab } from '../src/settings';
import { ConflictRecord, ConnectionSettings, DEFAULT_SETTINGS } from '../src/types';
import { App, ButtonComponent, PluginSettingTab, Setting, TextComponent } from './__mocks__/obsidian';

function createTab(conflicts: ConflictRecord[] = []) {
	let saved: ConnectionSettings = {
		region: DEFAULT_SETTINGS.region,
		bucket: 'saved-bucket',
		prefix: '',
		accessKeyId: 'saved-id',
		secretAccessKey: 'saved-secret',
	};
	const plugin = {
		settings: { ...DEFAULT_SETTINGS },
		getConnection: () => ({ ...saved }),
		saveConnection: vi.fn(async (connection: ConnectionSettings) => {
			saved = connection;
		}),
		testConnection: vi.fn(async () => 'Connected'),
		saveSettings: vi.fn(async () => true),
		getConflicts: () => conflicts,
		resolveConflict: vi.fn(async () => {}),
	};
	const tab = new S3SyncSettingTab(new App() as never, plugin as unknown as S3SyncPlugin);
	return { tab, plugin, saved: () => saved, updates: () => (tab as unknown as PluginSettingTab).updates };
}

function definition(tab: S3SyncSettingTab, name: string): SettingDefinitionItem {
	const items = tab.getSettingDefinitions().flatMap((item) => ('items' in item && item.items ? item.items : [item]));
	const found = items.find((item) => 'name' in item && item.name === name);
	if (!found) throw new Error(`No setting named "${name}"`);
	return found;
}

/** Renders an imperative row and returns its components. */
function render(tab: S3SyncSettingTab, name: string): unknown[] {
	const setting = new Setting({} as HTMLElement);
	(definition(tab, name) as SettingDefinitionRender).render(setting as never, {} as never);
	return setting.components;
}

describe('S3SyncSettingTab connection', () => {
	it('keeps edits out of the active connection until saved', async () => {
		const { tab, plugin, saved } = createTab();
		const [, save] = render(tab, 'Save connection') as ButtonComponent[];
		expect(save?.disabled).toBe(true);

		await tab.setControlValue('bucket', ' new-bucket ');
		const [secret] = render(tab, 'Secret access key') as TextComponent[];
		await secret?.change('new-secret');

		expect(tab.getControlValue('bucket')).toBe('new-bucket');
		expect(saved().bucket).toBe('saved-bucket');
		expect(save?.disabled).toBe(false);

		const [test] = render(tab, 'Test connection') as ButtonComponent[];
		await test?.click();
		expect(plugin.testConnection).toHaveBeenCalledWith(
			expect.objectContaining({ bucket: 'new-bucket', secretAccessKey: 'new-secret' }),
		);
		expect(saved().bucket).toBe('saved-bucket');

		await save?.click();
		expect(saved()).toEqual(expect.objectContaining({ bucket: 'new-bucket', accessKeyId: 'saved-id', secretAccessKey: 'new-secret' }));
		expect(save?.disabled).toBe(true);
	});

	it('drops unsaved edits on discard and when settings close', async () => {
		const { tab, updates } = createTab();

		await tab.setControlValue('bucket', 'draft-bucket');
		const [discard] = render(tab, 'Save connection') as ButtonComponent[];
		await discard?.click();
		expect(tab.getControlValue('bucket')).toBe('saved-bucket');
		expect(updates()).toBe(1);

		await tab.setControlValue('bucket', 'draft-bucket');
		tab.hide();
		expect(tab.getControlValue('bucket')).toBe('saved-bucket');
	});
});

describe('S3SyncSettingTab conflicts', () => {
	it('hides the conflicts list when there are none', () => {
		const [list] = createTab().tab.getSettingDefinitions();
		expect(list).toEqual(expect.objectContaining({ heading: 'Conflicts', visible: false }));
	});

	it('resolves a listed conflict with the chosen version', async () => {
		const { tab, plugin } = createTab([{ path: 'a.md', mode: 'both' }, { path: 'b.md', mode: 'local-only' }]);
		const [list] = tab.getSettingDefinitions();
		expect(list).toEqual(expect.objectContaining({ visible: true }));

		const [, keepRemote] = render(tab, 'b.md') as ButtonComponent[];
		await keepRemote?.click();

		expect(plugin.resolveConflict).toHaveBeenCalledWith('b.md', 'remote');
	});
});

describe('S3SyncSettingTab settings', () => {
	it('stores line lists and the interval in their persisted shapes', async () => {
		const { tab, plugin } = createTab();

		await tab.setControlValue('excludePatterns', 'tmp/**\n\n  drafts/** ');
		await tab.setControlValue('includeHiddenPaths', '.claude/**/');
		await tab.setControlValue('syncIntervalMinutes', '10');

		expect(plugin.settings.excludePatterns).toEqual(['tmp/**', 'drafts/**']);
		expect(plugin.settings.includeHiddenPaths).toEqual(['.claude/**']);
		expect(plugin.settings.syncIntervalMinutes).toBe(10);
		expect(tab.getControlValue('excludePatterns')).toBe('tmp/**\ndrafts/**');
		expect(tab.getControlValue('syncIntervalMinutes')).toBe('10');
		expect(plugin.saveSettings).toHaveBeenCalledTimes(3);
	});

	it('rejects hidden folder patterns that can never sync', async () => {
		const { tab } = createTab();
		const hidden = definition(tab, 'Sync hidden folders');
		const validate = 'control' in hidden && hidden.control?.type === 'textarea' ? hidden.control.validate : undefined;

		expect(await validate?.('.claude/**')).toBe('');
		expect(await validate?.('.obsidian/**')).toMatch(/^\.obsidian\/\*\*: /);
	});

	it('re-renders when a running sync refuses the change', async () => {
		const { tab, plugin, updates } = createTab();
		plugin.saveSettings.mockResolvedValueOnce(false);

		await tab.setControlValue('syncOnStartup', true);

		expect(updates()).toBe(1);
	});
});
