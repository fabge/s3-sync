import { describe, expect, it, vi } from 'vitest';
import { SyncEngine } from '../../src/sync/SyncEngine';
import { SyncJournal } from '../../src/sync/SyncJournal';
import { S3Provider } from '../../src/storage/S3Provider';
import { DEFAULT_SETTINGS, VaultEntry, VaultFile } from '../../src/types';
import { fingerprint } from '../../src/utils/fingerprint';
import { createFakeVault } from '../helpers/vaultPort';

describe('conflict crash recovery (two-phase artifactWritten)', () => {
	it('preserves the remote edit when killed between saving the conflict record and writing REMOTE_', async () => {
		const localBytes = new TextEncoder().encode('local edit');
		const remoteBytes = new TextEncoder().encode('remote edit');
		const localFp = await fingerprint(localBytes);
		const remoteFp = await fingerprint(remoteBytes);

		const files = new Map<string, VaultEntry>();
		const contents = new Map<string, Uint8Array>();
		const localFile: VaultFile = { path: 'note.md', stat: { mtime: 200, size: localBytes.byteLength } };
		files.set('note.md', localFile);
		contents.set('note.md', localBytes);

		const vault = createFakeVault(files);
		vault.readBinary = async (file) => {
			const bytes = contents.get(file.path) ?? new Uint8Array();
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		};
		vault.createBinary = async (path, data) => {
			const bytes = new Uint8Array(data);
			const created: VaultFile = { path, stat: { mtime: 300, size: bytes.byteLength } };
			files.set(path, created);
			contents.set(path, bytes);
			return created;
		};
		vault.modifyBinary = async (file, data) => {
			const bytes = new Uint8Array(data);
			contents.set(file.path, bytes);
			return file;
		};

		const settings = {
			...DEFAULT_SETTINGS,
			bucket: 'test-bucket',
			region: 'eu-central-1',
			protectModifyPercentage: 100,
		};
		const s3Provider = {
			listObjects: vi.fn().mockResolvedValue([{ key: 'note.md', size: remoteBytes.byteLength, etag: '"remote-etag"' }]),
			headObject: vi.fn().mockResolvedValue({ etag: 'remote-etag', fingerprint: remoteFp }),
			downloadFileWithMetadata: vi.fn().mockResolvedValue({
				content: remoteBytes,
				etag: 'remote-etag',
				fingerprint: remoteFp,
			}),
			uploadFile: vi.fn(),
			copyObject: vi.fn(),
			deleteFile: vi.fn(),
		} as unknown as S3Provider;

		// Run 1: seed journal as if the app was killed right after persisting
		// `artifactWritten: false` and before `REMOTE_note.md` was written to disk.
		const journalBeforeCrash = new SyncJournal(vault);
		await journalBeforeCrash.initialize();
		await journalBeforeCrash.setMetadata(
			'destinationFingerprint',
			JSON.stringify({ bucket: 'test-bucket', region: 'eu-central-1', prefix: '' }),
		);
		await journalBeforeCrash.setMetadata('lastSuccessfulSyncAt', 100);
		await journalBeforeCrash.setStateRecord({
			path: 'note.md',
			contentFingerprint: 'sha256:base',
			localMtime: 100,
			localSize: 4,
			remoteEtag: 'base-etag',
		});
		await journalBeforeCrash.setConflict({
			path: 'note.md',
			mode: 'both',
			remoteArtifactPath: 'REMOTE_note.md',
			artifactWritten: false,
			remoteEtag: 'remote-etag',
			remoteFingerprint: remoteFp,
		});
		expect(localFp).not.toBe(remoteFp);
		expect(files.has('REMOTE_note.md')).toBe(false);

		// Run 2: restart after crash, reload journal from disk, and sync again.
		const journalAfterRestart = new SyncJournal(vault);
		await journalAfterRestart.initialize();
		const engine = new SyncEngine(vault, s3Provider, journalAfterRestart, settings);
		const result = await engine.sync();

		expect(result.errors).toEqual([]);
		// Critical: must NOT upload local over the remote edit.
		expect(s3Provider.uploadFile).not.toHaveBeenCalled();
		// Remote edit survives in REMOTE_note.md, and local note stays untouched.
		expect(new TextDecoder().decode(contents.get('REMOTE_note.md'))).toBe('remote edit');
		expect(new TextDecoder().decode(contents.get('note.md'))).toBe('local edit');
		expect((await journalAfterRestart.getConflict('note.md'))?.artifactWritten).toBe(true);
	});
});
