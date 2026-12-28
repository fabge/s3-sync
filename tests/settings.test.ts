import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, ButtonComponent, SecretComponent, Setting, TextComponent } from './__mocks__/obsidian';
import type S3SyncPlugin from '../src/main';
import { S3SyncSettingTab } from '../src/settings';
import { ConnectionSettings, DEFAULT_SETTINGS } from '../src/types';

function createTab() {
	const plugin = {
		settings: { ...DEFAULT_SETTINGS, bucket: 'saved-bucket', accessKeyIdSecret: 'saved-id' },
		saveConnection: vi.fn(async (connection: ConnectionSettings) => {
			Object.assign(plugin.settings, connection);
		}),
		testConnection: vi.fn(async () => 'Connected'),
	};
	const tab = new S3SyncSettingTab(new App() as never, plugin as unknown as S3SyncPlugin);
	tab.display();
	return { tab, plugin };
}

const text = (name: string): TextComponent => Setting.named(name).components[0] as TextComponent;
const secret = (name: string): SecretComponent => Setting.named(name).components[0] as SecretComponent;
const button = (name: string, index: number): ButtonComponent =>
	Setting.named(name).components[index] as ButtonComponent;

describe('S3SyncSettingTab connection', () => {
	beforeEach(() => {
		Setting.rendered = [];
	});

	it('keeps edits out of the active connection until saved', async () => {
		const { plugin } = createTab();
		const save = button('Save connection', 1);
		expect(save.disabled).toBe(true);

		await text('Bucket').change(' new-bucket ');
		await secret('Access key ID').change('new-id');

		expect(plugin.settings.bucket).toBe('saved-bucket');
		expect(save.disabled).toBe(false);

		await button('Test connection', 0).click();
		expect(plugin.testConnection).toHaveBeenCalledWith(
			expect.objectContaining({ bucket: 'new-bucket', accessKeyIdSecret: 'new-id' }),
		);
		expect(plugin.settings.bucket).toBe('saved-bucket');

		await save.click();
		expect(plugin.saveConnection).toHaveBeenCalledWith(
			expect.objectContaining({ bucket: 'new-bucket', accessKeyIdSecret: 'new-id' }),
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
