import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, ButtonComponent, Setting, TextComponent } from './__mocks__/obsidian';
import type S3SyncPlugin from '../src/main';
import { S3SyncSettingTab } from '../src/settings';
import { ConnectionSettings, DEFAULT_SETTINGS } from '../src/types';

function createTab() {
	let saved: ConnectionSettings = {
		region: DEFAULT_SETTINGS.region,
		bucket: 'saved-bucket',
		prefix: '',
		accessKeyId: 'saved-id',
		secretAccessKey: 'saved-secret',
	};
	const plugin = {
		settings: DEFAULT_SETTINGS,
		getConnection: () => ({ ...saved }),
		saveConnection: vi.fn(async (connection: ConnectionSettings) => {
			saved = connection;
		}),
		testConnection: vi.fn(async () => 'Connected'),
	};
	const tab = new S3SyncSettingTab(new App() as never, plugin as unknown as S3SyncPlugin);
	tab.display();
	return { tab, plugin, saved: () => saved };
}

const text = (name: string): TextComponent => Setting.named(name).components[0] as TextComponent;
const button = (name: string, index: number): ButtonComponent =>
	Setting.named(name).components[index] as ButtonComponent;

describe('S3SyncSettingTab connection', () => {
	beforeEach(() => {
		Setting.rendered = [];
	});

	it('keeps edits out of the active connection until saved', async () => {
		const { plugin, saved } = createTab();
		const save = button('Save connection', 1);
		expect(save.disabled).toBe(true);

		await text('Bucket').change(' new-bucket ');
		await text('Access key ID').change('new-id');

		expect(saved().bucket).toBe('saved-bucket');
		expect(save.disabled).toBe(false);

		await button('Test connection', 0).click();
		expect(plugin.testConnection).toHaveBeenCalledWith(
			expect.objectContaining({ bucket: 'new-bucket', accessKeyId: 'new-id' }),
		);
		expect(saved().bucket).toBe('saved-bucket');

		await save.click();
		expect(plugin.saveConnection).toHaveBeenCalledWith(
			expect.objectContaining({ bucket: 'new-bucket', accessKeyId: 'new-id', secretAccessKey: 'saved-secret' }),
		);
		expect(save.disabled).toBe(true);
	});

	it('drops unsaved edits on discard and when settings close', async () => {
		const { tab } = createTab();

		await text('Bucket').change('draft-bucket');
		await button('Save connection', 0).click();
		expect(text('Bucket').getValue()).toBe('saved-bucket');

		await text('Bucket').change('draft-bucket');
		tab.hide();
		tab.display();
		expect(text('Bucket').getValue()).toBe('saved-bucket');
	});
});
