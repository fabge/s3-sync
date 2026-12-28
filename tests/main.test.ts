import { describe, expect, it } from 'vitest';
import { App } from './__mocks__/obsidian';
import S3SyncPlugin from '../src/main';
import { DEFAULT_SETTINGS } from '../src/types';

describe('S3SyncPlugin.saveConnection', () => {
	it('refuses while a sync is in progress and keeps the saved connection', async () => {
		const plugin = new S3SyncPlugin(new App() as never, { id: 's3-sync' } as never);
		plugin.settings = { ...DEFAULT_SETTINGS, bucket: 'saved-bucket' };
		Object.assign(plugin, { syncEngine: { isInProgress: () => true } });

		await expect(plugin.saveConnection({
			region: 'eu-central-1',
			bucket: 'new-bucket',
			prefix: '',
			accessKeyId: 'new-id',
			secretAccessKey: 'new-secret',
		})).rejects.toThrow('Wait for the current sync to finish');
		expect(plugin.getConnection()).toEqual({
			region: DEFAULT_SETTINGS.region,
			bucket: 'saved-bucket',
			prefix: '',
			accessKeyId: '',
			secretAccessKey: '',
		});
	});

	it('stores credentials in the Keychain and only the destination in settings', async () => {
		const plugin = new S3SyncPlugin(new App() as never, { id: 's3-sync' } as never);
		plugin.settings = { ...DEFAULT_SETTINGS };
		const connection = {
			region: 'eu-west-1',
			bucket: 'new-bucket',
			prefix: 'notes/',
			accessKeyId: 'new-id',
			secretAccessKey: 'new-secret',
		};

		await plugin.saveConnection(connection);

		expect(plugin.getConnection()).toEqual(connection);
		expect(JSON.stringify(await plugin.loadData())).not.toContain('new-secret');
	});
});
