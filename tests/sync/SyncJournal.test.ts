import { describe, expect, it, vi } from 'vitest';
import { SyncJournal } from '../../src/sync/SyncJournal';
import type { ConflictRecord, SyncStateRecord } from '../../src/types';
import { createFakeVault } from '../helpers/vaultPort';

function createStateRecord(overrides: Partial<SyncStateRecord> = {}): SyncStateRecord {
	return {
		path: 'notes/example.md',
		contentFingerprint: 'sha256:abc123',
		localMtime: 100,
		localSize: 200,
		remoteEtag: 'etag-1',
		...overrides,
	};
}

function createConflictRecord(overrides: Partial<ConflictRecord> = {}): ConflictRecord {
	return {
		path: 'notes/conflict.md',
		mode: 'both',
		remoteArtifactPath: 'notes/REMOTE_conflict.md',
		remoteEtag: 'etag-remote',
		...overrides,
	};
}

describe('SyncJournal', () => {
	it('throws for async methods before initialize is called', async () => {
		const journal = new SyncJournal(createFakeVault(new Map()));

		await expect(journal.setStateRecord(createStateRecord())).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.deleteStateRecord('notes/example.md')).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.getAllStateRecords()).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.setConflict(createConflictRecord())).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.deleteConflict('notes/conflict.md')).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.getAllConflicts()).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.getMetadata('key')).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.setMetadata('key', 1)).rejects.toThrow(/SyncJournal not initialized/);
		await expect(journal.resetForDestination('dest')).rejects.toThrow(/SyncJournal not initialized/);
	});

	it('persists state records, conflicts, and metadata to journal.json and reloads cleanly', async () => {
		const vault = createFakeVault(new Map());
		const journal = new SyncJournal(vault);
		await journal.initialize();

		const record = createStateRecord();
		const conflict = createConflictRecord();
		await journal.setStateRecord(record);
		await journal.setConflict(conflict);
		await journal.setMetadata('lastSuccessfulSyncAt', 12345);

		expect(vault.pluginFiles.has('journal.json')).toBe(true);

		const reloaded = new SyncJournal(vault);
		await reloaded.initialize();
		expect(await reloaded.getAllStateRecords()).toEqual([record]);
		expect(await reloaded.getAllConflicts()).toEqual([conflict]);
		expect(await reloaded.getMetadata('lastSuccessfulSyncAt')).toBe(12345);
	});

	it('deletes state records and conflicts', async () => {
		const vault = createFakeVault(new Map());
		const journal = new SyncJournal(vault);
		await journal.initialize();

		await journal.setStateRecord(createStateRecord());
		await journal.setConflict(createConflictRecord());
		await journal.deleteStateRecord('notes/example.md');
		await journal.deleteConflict('notes/conflict.md');

		expect(await journal.getAllStateRecords()).toEqual([]);
		expect(await journal.getAllConflicts()).toEqual([]);
	});

	it('serializes concurrent writes without losing updates', async () => {
		const vault = createFakeVault(new Map());
		const journal = new SyncJournal(vault);
		await journal.initialize();

		await Promise.all([
			journal.setStateRecord(createStateRecord({ path: 'a.md' })),
			journal.setStateRecord(createStateRecord({ path: 'b.md' })),
			journal.setStateRecord(createStateRecord({ path: 'c.md' })),
		]);

		const reloaded = new SyncJournal(vault);
		await reloaded.initialize();
		const paths = (await reloaded.getAllStateRecords()).map((r) => r.path).sort();
		expect(paths).toEqual(['a.md', 'b.md', 'c.md']);
	});

	it('resets all stores and stamps destinationFingerprint', async () => {
		const vault = createFakeVault(new Map());
		const journal = new SyncJournal(vault);
		await journal.initialize();

		await journal.setStateRecord(createStateRecord());
		await journal.setConflict(createConflictRecord());
		await journal.setMetadata('lastSuccessfulSyncAt', 999);

		await journal.resetForDestination('{"bucket":"new","region":"eu-central-1","prefix":""}');

		expect(await journal.getAllStateRecords()).toEqual([]);
		expect(await journal.getAllConflicts()).toEqual([]);
		expect(await journal.getMetadata('lastSuccessfulSyncAt')).toBeUndefined();
		expect(await journal.getMetadata('destinationFingerprint')).toBe(
			'{"bucket":"new","region":"eu-central-1","prefix":""}',
		);
	});

	it('enters recoverable corruption state on truncated or empty journal.json without throwing in initialize', async () => {
		const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const vault = createFakeVault(new Map());
		vault.pluginFiles.set('journal.json', '{truncated');

		const journal = new SyncJournal(vault);
		await expect(journal.initialize()).resolves.toBeUndefined();
		expect(journal.getCorruptionError()).toMatch(/damaged/i);
		await expect(journal.getAllStateRecords()).rejects.toThrow(/damaged/i);

		await journal.resetForDestination('{"bucket":"ok","region":"eu-central-1","prefix":""}');
		expect(journal.getCorruptionError()).toBeNull();
		expect(await journal.getAllStateRecords()).toEqual([]);
		consoleErrorSpy.mockRestore();
	});

	it('coalesces writes inside withBatch into a single disk write', async () => {
		const vault = createFakeVault(new Map());
		const writeSpy = vi.spyOn(vault, 'writePluginFile');
		const journal = new SyncJournal(vault);
		await journal.initialize();

		await journal.withBatch(async () => {
			for (let i = 0; i < 10; i++) {
				await journal.setStateRecord(createStateRecord({ path: `note-${i}.md` }));
			}
		});

		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(await journal.getAllStateRecords()).toHaveLength(10);
	});

	it('flushes setConflict immediately even inside withBatch', async () => {
		const vault = createFakeVault(new Map());
		const writeSpy = vi.spyOn(vault, 'writePluginFile');
		const journal = new SyncJournal(vault);
		await journal.initialize();

		await journal.withBatch(async () => {
			await journal.setConflict(createConflictRecord());
			expect(writeSpy).toHaveBeenCalledTimes(1);
		});
	});

	it('recovers from journal.json.tmp when journal.json is missing after a crash mid-save', async () => {
		const vault = createFakeVault(new Map());
		const record = createStateRecord();
		vault.pluginFiles.set('journal.json.tmp', JSON.stringify({
			version: 1,
			records: { [record.path]: record },
			conflicts: {},
			metadata: { destinationFingerprint: '{"bucket":"b","region":"eu-central-1","prefix":""}' },
		}));

		const journal = new SyncJournal(vault);
		await journal.initialize();

		expect(journal.getCorruptionError()).toBeNull();
		expect(await journal.getAllStateRecords()).toEqual([record]);
		expect(vault.pluginFiles.has('journal.json')).toBe(true);
	});
});
