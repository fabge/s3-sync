import { beforeEach, describe, expect, it, test, vi, type Mock } from 'vitest';
vi.mock('../../src/utils/fingerprint', () => ({
	fingerprint: vi.fn(),
}));

vi.mock('../../src/utils/vaultFiles', () => ({
	readVaultFile: vi.fn(),
	toArrayBuffer: vi.fn(),
}));

import { App, FileStats, TFile, TFolder, Vault } from 'obsidian';
import { VaultEntry, VaultFile, VaultLike } from '../../src/types';
import { createFakeVault } from '../helpers/vaultPort';
import { SyncExecutor } from '../../src/sync/SyncExecutor';
import {
	ConflictRecord,
	S3DownloadResult,
	S3HeadResult,
	SyncAction,
	SyncError,
	SyncPlanItem,
	SyncProgress,
	SyncResult,
	SyncStateRecord,
} from '../../src/types';
import { readVaultFile, toArrayBuffer } from '../../src/utils/vaultFiles';
import { fingerprint } from '../../src/utils/fingerprint';

class TestTFile extends TFile {
	content: string | Uint8Array;

	constructor(path: string, content: string | Uint8Array = '', stats: Partial<FileStats> = {}) {
		super();
		this.path = path;
		this.content = content;

		const name = path.split('/').pop() ?? path;
		const dotIndex = name.lastIndexOf('.');
		this.name = name;
		this.basename = dotIndex > 0 ? name.slice(0, dotIndex) : name;
		this.extension = dotIndex > 0 ? name.slice(dotIndex + 1) : '';

		const size = typeof content === 'string' ? content.length : content.byteLength;
		this.stat = {
			ctime: stats.ctime ?? 100,
			mtime: stats.mtime ?? 200,
			size: stats.size ?? size,
		};
	}
}

class TestTFolder extends TFolder {
	constructor(path: string) {
		super();
		this.path = path;
		this.name = path.split('/').pop() ?? path;
	}
}

interface VaultWithMocks {
	getAbstractFileByPath: Mock<(...args: [string]) => TFile | TFolder | null>;
	readBinary: Mock<(...args: [TFile]) => Promise<ArrayBuffer>>;
	rename: Mock<(...args: [TFile, string]) => Promise<void>>;
	createFolder: Mock<(...args: [string]) => Promise<TFolder>>;
	createBinary: Mock<(...args: [string, ArrayBuffer]) => Promise<TFile>>;
	modifyBinary: Mock<(...args: [TFile, ArrayBuffer]) => Promise<void>>;
}

interface FileManagerWithMocks {
	trashFile: Mock<(...args: [TFile]) => Promise<void>>;
}

interface AppWithMocks {
	vault: VaultWithMocks;
	fileManager: FileManagerWithMocks;
}

interface MockS3Provider {
	headObject: Mock<(...args: [string]) => Promise<S3HeadResult | null | undefined>>;
	uploadFile: Mock<(...args: [string, Uint8Array, Record<string, unknown>]) => Promise<string>>;
	copyObject: Mock<(...args: [string, string, Record<string, unknown>?]) => Promise<string>>;
	downloadFileWithMetadata: Mock<(...args: [string]) => Promise<S3DownloadResult | null>>;
	testConnection: Mock<() => Promise<string>>;
	deleteFile: Mock<(...args: [string, string?]) => Promise<void>>;
}

interface MockJournal {
	setStateRecord: Mock<(...args: [SyncStateRecord]) => Promise<void>>;
	deleteStateRecord: Mock<(...args: [string]) => Promise<void>>;
	setConflict: Mock<(...args: [ConflictRecord]) => Promise<void>>;
	deleteConflict: Mock<(...args: [string]) => Promise<void>>;
	getAllConflicts: Mock<() => Promise<ConflictRecord[]>>;
	withBatch: Mock<(...args: [() => Promise<unknown>]) => Promise<unknown>>;
}

interface ExecutorInternals {
	executeItem(item: SyncPlanItem, result: SyncResult): Promise<void>;
	executeAdopt(item: SyncPlanItem): Promise<void>;
	executeUpload(item: SyncPlanItem): Promise<void>;
	executeDownload(item: SyncPlanItem): Promise<void>;
	executeDeleteLocal(item: SyncPlanItem): Promise<void>;
	executeDeleteRemote(item: SyncPlanItem): Promise<void>;
	executeRenameRemote(item: SyncPlanItem): Promise<void>;
	executeConflict(item: SyncPlanItem): Promise<void>;
	executeForget(item: SyncPlanItem): Promise<void>;
	writeLocalFile(path: string, content: Uint8Array): Promise<VaultFile>;
	ensureParentFolders(path: string): Promise<void>;
	toSyncError(path: string, action: SyncAction, error: unknown): SyncError;
}

interface ExecutorContext {
	app: AppWithMocks;
	vaultPort: VaultLike;
	vaultEntries: Map<string, TFile | TFolder>;
	s3Provider: MockS3Provider;
	journal: MockJournal;
	executor: SyncExecutor;
	internals: ExecutorInternals;
	addFile(path: string, content?: string | Uint8Array, stats?: Partial<FileStats>): TFile;
	addFolder(path: string): TFolder;
	removeEntry(path: string): void;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
}

const mockedReadVaultFile = vi.mocked(readVaultFile);
const mockedToArrayBuffer = vi.mocked(toArrayBuffer);
const mockedFingerprint = vi.mocked(fingerprint);

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});

	return { promise, resolve, reject };
}

async function flushPromises(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	await Promise.resolve();
	await Promise.resolve();
}

function createPlanItem(action: SyncAction, overrides: Partial<SyncPlanItem> = {}): SyncPlanItem {
	return {
		path: 'notes/test.md',
		action,
		...overrides,
	};
}

function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function createResult(): SyncResult {
	return {
		completedAt: 0,
		filesUploaded: 0,
		filesDownloaded: 0,
		filesDeleted: 0,
		conflicts: [],
		errors: [],
	};
}

function createConflictRecord(path: string): ConflictRecord {
	return {
		path,
		mode: 'both',
	};
}

function createDownloadResult(overrides: Partial<S3DownloadResult> = {}): S3DownloadResult {
	return {
		content: new Uint8Array([1, 2, 3]),
		etag: 'remote-etag',
		...overrides,
	};
}

function createHeadResult(overrides: Partial<S3HeadResult> = {}): S3HeadResult {
	return {
		etag: 'remote-etag',
		fingerprint: 'remote-fingerprint',
		...overrides,
	};
}

function createExecutorContext(): ExecutorContext {
	const vaultEntries = new Map<string, TFile | TFolder>();
	const vault = new Vault() as unknown as VaultWithMocks;
	vault.getAbstractFileByPath = vi.fn((path: string) => vaultEntries.get(path) ?? null);
	vault.readBinary = vi.fn((_file: TFile) => Promise.resolve(new ArrayBuffer(0)));
	vault.createBinary = vi.fn(async (path: string, data: ArrayBuffer) => {
		const content = new Uint8Array(data);
		const file = new TestTFile(path, content, { size: content.byteLength });
		vaultEntries.set(path, file);
		return file;
	});
	vault.modifyBinary = vi.fn(async (file: TFile, data: ArrayBuffer) => {
		const mutableFile = file as TestTFile;
		const content = new Uint8Array(data);
		mutableFile.content = content;
		mutableFile.stat = { ...mutableFile.stat, size: content.byteLength };
	});
	vault.rename = vi.fn(async (file: TFile, newPath: string) => {
		vaultEntries.delete(file.path);
		const mutableFile = file as TestTFile;
		mutableFile.path = newPath;
		mutableFile.name = newPath.split('/').pop() ?? newPath;
		vaultEntries.set(newPath, mutableFile);
	});
	vault.createFolder = vi.fn(async (path: string) => {
		const folder = new TestTFolder(path);
		vaultEntries.set(path, folder);
		return folder;
	});

	const app = new App() as unknown as AppWithMocks;
	app.vault = vault;
	app.fileManager = {
		trashFile: vi.fn(async (file: TFile) => {
			vaultEntries.delete(file.path);
		}),
	};

	const s3Provider: MockS3Provider = {
		headObject: vi.fn(),
		uploadFile: vi.fn(),
		copyObject: vi.fn(),
		downloadFileWithMetadata: vi.fn(),
		deleteFile: vi.fn(),
		testConnection: vi.fn().mockResolvedValue('ok'),
	};

	const journal: MockJournal = {
		setStateRecord: vi.fn().mockResolvedValue(undefined),
		deleteStateRecord: vi.fn().mockResolvedValue(undefined),
		setConflict: vi.fn().mockResolvedValue(undefined),
		deleteConflict: vi.fn().mockResolvedValue(undefined),
		getAllConflicts: vi.fn().mockResolvedValue([]),
		withBatch: vi.fn((op: () => Promise<unknown>) => op()),
	};

	// The executor now depends on the structural vault port rather than App,
	// so the mocks above are exposed through the same shape the plugin adapter
	// builds. Assertions keep targeting the underlying vault/fileManager mocks.
	const vaultPort: VaultLike = {
		configDir: '.obsidian',
		getFiles: () => [],
		getHiddenFiles: () => Promise.resolve([]),
		getAbstractFileByPath: (path: string) =>
			Promise.resolve(vault.getAbstractFileByPath(path) as VaultEntry | null),
		readBinary: (file) => vault.readBinary(file as unknown as TFile),
		modifyBinary: async (file, data) => { await vault.modifyBinary(file as unknown as TFile, data); return file; },
		createBinary: (path, data) => vault.createBinary(path, data),
		createFolder: (path) => vault.createFolder(path),
		rename: (entry, newPath) => vault.rename(entry as unknown as TFile, newPath),
		trashFile: (file) => app.fileManager.trashFile(file as unknown as TFile),
		readPluginFile: () => Promise.resolve(null),
		writePluginFile: () => Promise.resolve(),
	};

	const executor = new SyncExecutor(
		vaultPort,
		s3Provider as never,
		journal as never,
	);

	const internals = executor as unknown as ExecutorInternals;

	return {
		app,
		vaultPort,
		vaultEntries,
		s3Provider,
		journal,
		executor,
		internals,
		addFile(path: string, content: string | Uint8Array = '', stats: Partial<FileStats> = {}): TFile {
			const file = new TestTFile(path, content, stats);
			vaultEntries.set(path, file);
			return file;
		},
		addFolder(path: string): TFolder {
			const folder = new TestTFolder(path);
			vaultEntries.set(path, folder);
			return folder;
		},
		removeEntry(path: string): void {
			vaultEntries.delete(path);
		},
	};
}

describe('SyncExecutor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockedReadVaultFile.mockResolvedValue(encode('vault-content'));
		mockedFingerprint.mockResolvedValue('fingerprint-1');
		mockedToArrayBuffer.mockImplementation((content: Uint8Array) => content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength));
	});

	describe('execute', () => {
		it('returns a successful empty result for an empty plan', async () => {
			const { executor, journal } = createExecutorContext();

			const result = await executor.execute([]);

			expect(result.filesUploaded).toBe(0);
			expect(result.filesDownloaded).toBe(0);
			expect(result.filesDeleted).toBe(0);
			expect(result.errors).toEqual([]);
			expect(result.conflicts).toEqual([]);
			expect(result.completedAt).toBeGreaterThan(0);
			expect(journal.getAllConflicts).toHaveBeenCalledTimes(1);
		});

		it('reports progress before execution and after each completed item', async () => {
			const { executor, internals } = createExecutorContext();
			const progress: SyncProgress[] = [];
			vi.spyOn(internals, 'executeItem').mockResolvedValue(undefined);

			await executor.execute(
				[
					createPlanItem('upload', { path: 'upload.md' }),
					createPlanItem('download', { path: 'download.md' }),
				],
				(value) => progress.push(value),
			);

			expect(progress).toEqual([
				{ phase: 'syncing', completed: 0, total: 2 },
				{ phase: 'syncing', completed: 1, total: 2 },
				{ phase: 'syncing', completed: 2, total: 2 },
			]);
		});

		it('keeps executing when the progress callback throws', async () => {
			const { executor, internals } = createExecutorContext();
			const executeItem = vi.spyOn(internals, 'executeItem').mockResolvedValue(undefined);
			vi.spyOn(console, 'error').mockImplementation(() => undefined);

			const result = await executor.execute(
				[
					createPlanItem('upload', { path: 'one.md' }),
					createPlanItem('upload', { path: 'two.md' }),
				],
				() => {
					throw new Error('render failed');
				},
			);

			expect(executeItem).toHaveBeenCalledTimes(2);
			expect(result.errors).toEqual([]);
		});

		it('dispatches multiple items and increments file counters correctly', async () => {
			const { executor, internals, journal } = createExecutorContext();
			vi.spyOn(internals, 'executeAdopt').mockResolvedValue(undefined);
			vi.spyOn(internals, 'executeUpload').mockResolvedValue(undefined);
			vi.spyOn(internals, 'executeDownload').mockResolvedValue(undefined);
			vi.spyOn(internals, 'executeDeleteLocal').mockResolvedValue(undefined);
			vi.spyOn(internals, 'executeDeleteRemote').mockResolvedValue(undefined);
			vi.spyOn(internals, 'executeConflict').mockResolvedValue(undefined);
			vi.spyOn(internals, 'executeForget').mockResolvedValue(undefined);
			journal.getAllConflicts.mockResolvedValue([createConflictRecord('from-journal.md')]);

			const result = await executor.execute([
				createPlanItem('adopt', { path: 'adopt.md' }),
				createPlanItem('upload', { path: 'upload.md' }),
				createPlanItem('download', { path: 'download.md' }),
				createPlanItem('delete-local', { path: 'delete-local.md' }),
				createPlanItem('delete-remote', { path: 'delete-remote.md' }),
				createPlanItem('conflict', { path: 'conflict.md', conflictMode: 'both' }),
				createPlanItem('forget', { path: 'forget.md' }),
				createPlanItem('skip', { path: 'skip.md' }),
			]);

			expect(result.filesUploaded).toBe(1);
			expect(result.filesDownloaded).toBe(1);
			expect(result.filesDeleted).toBe(2);
			expect(result.conflicts).toEqual([createConflictRecord('from-journal.md')]);
			expect(result.errors).toEqual([]);
		});

		it('runs with bounded concurrency and schedules more work as slots free up', async () => {
			const { executor, internals } = createExecutorContext();
			const deferreds: Deferred<void>[] = [];
			let active = 0;
			let maxActive = 0;

			vi.spyOn(internals, 'executeItem').mockImplementation(async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				const deferred = createDeferred<void>();
				deferreds.push(deferred);
				await deferred.promise;
				active--;
			});

			const plan = [1, 2, 3, 4, 5].map((index) => createPlanItem('skip', { path: `file-${index}.md` }));
			const execution = executor.execute(plan);

			await flushPromises();
			expect(internals.executeItem).toHaveBeenCalledTimes(4);
			expect(maxActive).toBe(4);

			deferreds[0]?.resolve(undefined);
			await flushPromises();

			expect(internals.executeItem).toHaveBeenCalledTimes(5);

			for (const deferred of deferreds.slice(1)) {
				deferred.resolve(undefined);
			}

			await execution;
		});

		it('keeps going past failing files while S3 is reachable', async () => {
			const { executor, internals, s3Provider } = createExecutorContext();
			vi.spyOn(console, 'error').mockImplementation(() => undefined);
			vi.spyOn(internals, 'executeItem').mockImplementation(async (item) => {
				if (item.path.startsWith('bad')) throw new Error('broken file');
			});
			const bad = Array.from({ length: 6 }, (_, i) => createPlanItem('download', { path: `bad-${i}.md` }));
			const good = Array.from({ length: 10 }, (_, i) => createPlanItem('upload', { path: `good-${i}.md` }));

			const result = await executor.execute([...bad, ...good]);

			expect(internals.executeItem).toHaveBeenCalledTimes(16);
			expect(result.errors).toHaveLength(6);
			expect(s3Provider.testConnection).toHaveBeenCalled();
		});

		it('stops and reports the unattempted changes when S3 is unreachable', async () => {
			const { executor, internals, s3Provider } = createExecutorContext();
			vi.spyOn(console, 'error').mockImplementation(() => undefined);
			s3Provider.testConnection.mockRejectedValue(new Error('offline'));
			vi.spyOn(internals, 'executeItem').mockRejectedValue(new Error('network down'));

			const result = await executor.execute(
				Array.from({ length: 40 }, (_, i) => createPlanItem('upload', { path: `file-${i}.md` })),
			);

			const attempted = vi.mocked(internals.executeItem).mock.calls.length;
			expect(attempted).toBeLessThan(10);
			expect(result.errors[result.errors.length - 1]?.message).toContain(`${40 - attempted} change(s) were not attempted`);
		});

		it('gives up after a long run of failures even when S3 is reachable', async () => {
			const { executor, internals } = createExecutorContext();
			vi.spyOn(console, 'error').mockImplementation(() => undefined);
			vi.spyOn(internals, 'executeItem').mockRejectedValue(new Error('disk full'));

			await executor.execute(
				Array.from({ length: 200 }, (_, i) => createPlanItem('download', { path: `file-${i}.md` })),
			);

			expect(vi.mocked(internals.executeItem).mock.calls.length).toBeLessThan(60);
		});

		it('captures item failures as SyncError objects and marks success only when there are no errors', async () => {
			const { executor, internals } = createExecutorContext();
			const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
			vi.spyOn(internals, 'executeItem')
				.mockRejectedValueOnce(new Error('boom'))
				.mockRejectedValueOnce('bad payload');

			const result = await executor.execute([
				createPlanItem('upload', { path: 'error-a.md' }),
				createPlanItem('download', { path: 'error-b.md' }),
			]);

			expect(result.errors).toEqual([
				{ path: 'error-a.md', action: 'upload', message: 'boom', recoverable: true },
				{ path: 'error-b.md', action: 'download', message: 'Unknown error', recoverable: true },
			]);
			expect(consoleErrorSpy).toHaveBeenCalledTimes(2);

			consoleErrorSpy.mockRestore();
		});

		it('replaces in-memory conflict paths with journal conflicts at the end', async () => {
			const { executor, internals, journal } = createExecutorContext();
			vi.spyOn(internals, 'executeConflict').mockResolvedValue(undefined);
			journal.getAllConflicts.mockResolvedValue([
				createConflictRecord('journal-a.md'),
				createConflictRecord('journal-b.md'),
			]);

			const result = await executor.execute([
				createPlanItem('conflict', { path: 'local-conflict.md', conflictMode: 'both' }),
			]);

			expect(result.conflicts).toEqual([
				createConflictRecord('journal-a.md'),
				createConflictRecord('journal-b.md'),
			]);
		});
	});

	describe('executeItem', () => {
		const actionCases: Array<{
			action: SyncAction;
			method: keyof ExecutorInternals | null;
			counter?: keyof Pick<SyncResult, 'filesUploaded' | 'filesDownloaded' | 'filesDeleted'>;
		}> = [
			{ action: 'adopt', method: 'executeAdopt' },
			{ action: 'upload', method: 'executeUpload', counter: 'filesUploaded' },
			{ action: 'download', method: 'executeDownload', counter: 'filesDownloaded' },
			{ action: 'delete-local', method: 'executeDeleteLocal', counter: 'filesDeleted' },
			{ action: 'delete-remote', method: 'executeDeleteRemote', counter: 'filesDeleted' },
			{ action: 'forget', method: 'executeForget' },
			{ action: 'skip', method: null },
		];

		it.each(actionCases)('dispatches $action and updates counters', async ({ action, method, counter }) => {
			const { internals } = createExecutorContext();
			const result = createResult();
			const item = createPlanItem(action, { path: `${action}.md` });

			if (method) {
				const spy = vi.spyOn(internals, method).mockResolvedValue(undefined);
				await internals.executeItem(item, result);

				expect(spy).toHaveBeenCalledWith(item);
				if (counter) {
					expect(result[counter]).toBe(1);
				}
			} else {
				await internals.executeItem(item, result);
				expect(result.filesUploaded).toBe(0);
				expect(result.filesDownloaded).toBe(0);
				expect(result.filesDeleted).toBe(0);
			}
		});

		it('dispatches conflict items without touching counters (conflicts come from the journal)', async () => {
			const { internals } = createExecutorContext();
			const result = createResult();
			const item = createPlanItem('conflict', { path: 'conflict.md', conflictMode: 'both' });
			const conflictSpy = vi.spyOn(internals, 'executeConflict').mockResolvedValue(undefined);

			await internals.executeItem(item, result);

			expect(conflictSpy).toHaveBeenCalledWith(item);
			expect(result.conflicts).toEqual([]);
		});
	});

	describe('executeAdopt', () => {
		it('adopts the current local and remote baseline and clears conflicts', async () => {
			const { internals, app, vaultPort, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'local body', { mtime: 321, size: 10 });
			s3Provider.headObject.mockResolvedValue(createHeadResult());
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			mockedReadVaultFile.mockResolvedValue(encode('local body'));
			mockedFingerprint.mockResolvedValue('local-fingerprint');

			await internals.executeAdopt(createPlanItem('adopt'));

			expect(s3Provider.headObject).toHaveBeenCalledWith('notes/test.md');
			expect(mockedReadVaultFile).toHaveBeenCalledWith(vaultPort, file);
			expect(mockedFingerprint).toHaveBeenCalledWith(encode('local body'));
			expect(journal.setStateRecord).toHaveBeenCalledWith(expect.objectContaining({
				path: 'notes/test.md',
				contentFingerprint: 'local-fingerprint',
				localMtime: 321,
				localSize: 10,
				remoteEtag: 'remote-etag',
			}));
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});

		it('reuses planner fingerprint and ETag without redundant HEAD or re-hash', async () => {
			const { internals, app, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'local body', { mtime: 321, size: 10 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);

			await internals.executeAdopt(createPlanItem('adopt', {
				expectedRemoteEtag: 'planned-etag',
				localFingerprint: 'sha256:planned',
				expectedLocalMtime: 321,
				expectedLocalSize: 10,
			}));

			expect(s3Provider.headObject).not.toHaveBeenCalled();
			expect(mockedReadVaultFile).not.toHaveBeenCalled();
			expect(journal.setStateRecord).toHaveBeenCalledWith(expect.objectContaining({
				path: 'notes/test.md',
				contentFingerprint: 'sha256:planned',
				remoteEtag: 'planned-etag',
			}));
		});

		it('throws when the local file changed since planning', async () => {
			const { internals, app, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'changed body', { mtime: 999, size: 12 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			s3Provider.headObject.mockResolvedValue(createHeadResult());

			await expect(internals.executeAdopt(createPlanItem('adopt', {
				expectedLocalMtime: 321,
				expectedLocalSize: 10,
			}))).rejects.toThrow('Local file notes/test.md changed since planning. Skipping adopt.');

			expect(journal.setStateRecord).not.toHaveBeenCalled();
		});

		it('throws when the remote file disappears before adopt executes', async () => {
			const { internals, app, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'local body');
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			s3Provider.headObject.mockResolvedValue(null);

			await expect(internals.executeAdopt(createPlanItem('adopt'))).rejects.toThrow('Remote file disappeared during adopt: notes/test.md');

			expect(mockedFingerprint).not.toHaveBeenCalled();
			expect(journal.setStateRecord).not.toHaveBeenCalled();
		});

		it('throws when the local file disappears before adopt executes', async () => {
			const { internals, app, s3Provider, journal } = createExecutorContext();
			app.vault.getAbstractFileByPath.mockReturnValue(null);
			s3Provider.headObject.mockResolvedValue(createHeadResult());

			await expect(internals.executeAdopt(createPlanItem('adopt'))).rejects.toThrow('Local file disappeared during adopt: notes/test.md');

			expect(mockedFingerprint).not.toHaveBeenCalled();
			expect(journal.setStateRecord).not.toHaveBeenCalled();
		});
	});

	describe('executeUpload', () => {
		it('uploads a local file with If-None-Match when the remote must be absent', async () => {
			const { internals, app, vaultPort, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'upload me', { mtime: 444, size: 9 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			mockedReadVaultFile.mockResolvedValue(encode('upload me'));
			mockedFingerprint.mockResolvedValue('upload-fingerprint');
			s3Provider.uploadFile.mockResolvedValue('etag-uploaded');

			await internals.executeUpload(createPlanItem('upload', { expectRemoteAbsent: true }));

			expect(mockedReadVaultFile).toHaveBeenCalledWith(vaultPort, file);
			expect(mockedFingerprint).toHaveBeenCalledWith(encode('upload me'));
			expect(s3Provider.uploadFile).toHaveBeenCalledWith('notes/test.md', new TextEncoder().encode('upload me'), {
				ifMatch: undefined,
				ifNoneMatch: '*',
				metadata: {
					'obsidian-fingerprint': 'upload-fingerprint',
				},
			});
			expect(journal.setStateRecord).toHaveBeenCalledWith(expect.objectContaining({
				path: 'notes/test.md',
				contentFingerprint: 'upload-fingerprint',
				localMtime: 444,
				localSize: 9,
				remoteEtag: 'etag-uploaded',
			}));
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});

		it('passes payloadHash to uploadFile when fingerprint is a sha256 digest', async () => {
			const { internals, app, addFile, s3Provider } = createExecutorContext();
			const file = addFile('notes/test.md', 'upload me', { mtime: 444, size: 9 });
			const hex = 'a'.repeat(64);
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			mockedReadVaultFile.mockResolvedValue(encode('upload me'));
			mockedFingerprint.mockResolvedValue(`sha256:${hex}`);
			s3Provider.uploadFile.mockResolvedValue('etag-uploaded');

			await internals.executeUpload(createPlanItem('upload', { expectedRemoteEtag: 'expected-etag' }));

			expect(s3Provider.uploadFile).toHaveBeenCalledWith('notes/test.md', new TextEncoder().encode('upload me'), {
				ifMatch: 'expected-etag',
				ifNoneMatch: undefined,
				metadata: {
					'obsidian-fingerprint': `sha256:${hex}`,
				},
				payloadHash: hex,
			});
		});

		it('uploads with If-Match when an expected remote ETag is provided', async () => {
			const { internals, app, addFile, s3Provider } = createExecutorContext();
			const file = addFile('notes/test.md', 'upload me', { mtime: 444, size: 9 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			mockedReadVaultFile.mockResolvedValue(encode('upload me'));
			s3Provider.uploadFile.mockResolvedValue('etag-uploaded');

			await internals.executeUpload(createPlanItem('upload', { expectedRemoteEtag: 'expected-etag' }));

			expect(s3Provider.uploadFile).toHaveBeenCalledWith('notes/test.md', new TextEncoder().encode('upload me'), expect.objectContaining({
				ifMatch: 'expected-etag',
				ifNoneMatch: undefined,
			}));
		});

		it('does not record an upload when the local file changed after planning', async () => {
			const { internals, app, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'changed', { mtime: 999, size: 7 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);

			await expect(internals.executeUpload(createPlanItem('upload', {
				expectedLocalMtime: 444,
				expectedLocalSize: 9,
			}))).rejects.toThrow('Local file notes/test.md changed since planning. Skipping upload.');

			expect(s3Provider.uploadFile).not.toHaveBeenCalled();
			expect(journal.setStateRecord).not.toHaveBeenCalled();
		});

		it('records the uploaded snapshot even if the local file mutates mid-upload', async () => {
			const { internals, app, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'upload me', { mtime: 444, size: 9 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			mockedReadVaultFile.mockResolvedValue(encode('upload me'));
			mockedFingerprint.mockResolvedValue('upload-fingerprint');
			s3Provider.uploadFile.mockImplementation(async () => {
				file.stat = { ...file.stat, mtime: 555, size: 10 };
				return 'etag-uploaded';
			});

			await internals.executeUpload(createPlanItem('upload'));

			expect(journal.setStateRecord).toHaveBeenCalledWith({
				path: 'notes/test.md',
				contentFingerprint: 'upload-fingerprint',
				localMtime: 444,
				localSize: 9,
				remoteEtag: 'etag-uploaded',
			});
		});

		it('throws when the local file is not present in the vault', async () => {
			const { internals, app } = createExecutorContext();
			app.vault.getAbstractFileByPath.mockReturnValue(null);

			await expect(internals.executeUpload(createPlanItem('upload'))).rejects.toThrow('File not found for upload: notes/test.md');
		});
	});

	describe('executeDownload', () => {
		it('downloads content, writes the raw bytes locally, and records new state', async () => {
			const { internals, addFile, s3Provider, journal, app } = createExecutorContext();
			const localFile = addFile('notes/test.md', 'hello world', { mtime: 654, size: 11 });
			const writeSpy = vi.spyOn(internals, 'writeLocalFile').mockResolvedValue(localFile);
			s3Provider.downloadFileWithMetadata.mockResolvedValue(createDownloadResult({ content: encode('hello world') }));
			app.vault.getAbstractFileByPath.mockReturnValue(localFile);

			await internals.executeDownload(createPlanItem('download', {
				expectedLocalMtime: 654,
				expectedLocalSize: 11,
			}));

			expect(s3Provider.downloadFileWithMetadata).toHaveBeenCalledWith('notes/test.md');
			expect(writeSpy.mock.calls[0]?.slice(0, 2)).toEqual(['notes/test.md', encode('hello world')]);
			expect(mockedFingerprint).toHaveBeenCalledWith(encode('hello world'));
			expect(journal.setStateRecord).toHaveBeenCalledWith(expect.objectContaining({
				path: 'notes/test.md',
				contentFingerprint: 'fingerprint-1',
				localMtime: 654,
				localSize: 11,
				remoteEtag: 'remote-etag',
			}));
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});

		it('downloads binary content and writes bytes to the vault', async () => {
			const { internals, addFile, s3Provider, app } = createExecutorContext();
			const plaintext = new Uint8Array([7, 8, 9]);
			const localFile = addFile('notes/test.png', plaintext, { mtime: 777, size: 3 });
			const writeSpy = vi.spyOn(internals, 'writeLocalFile').mockResolvedValue(localFile);
			s3Provider.downloadFileWithMetadata.mockResolvedValue(createDownloadResult({ content: plaintext }));
			app.vault.getAbstractFileByPath.mockReturnValue(localFile);

			await internals.executeDownload(createPlanItem('download', {
				path: 'notes/test.png',
				expectedLocalMtime: 777,
				expectedLocalSize: 3,
			}));

			expect(writeSpy.mock.calls[0]?.slice(0, 2)).toEqual(['notes/test.png', plaintext]);
			expect(mockedFingerprint).toHaveBeenCalledWith(plaintext);
		});

		it('throws when the remote file disappears during download', async () => {
			const { internals, s3Provider } = createExecutorContext();
			s3Provider.downloadFileWithMetadata.mockResolvedValue(null);

			await expect(internals.executeDownload(createPlanItem('download'))).rejects.toThrow('Remote file disappeared during sync: notes/test.md');
		});

		it('does not overwrite a local file that changed after planning', async () => {
			const { internals, addFile, s3Provider, app } = createExecutorContext();
			const changedFile = addFile('notes/test.md', 'changed', { mtime: 999, size: 7 });
			const writeSpy = vi.spyOn(internals, 'writeLocalFile').mockResolvedValue(changedFile);
			s3Provider.downloadFileWithMetadata.mockResolvedValue(createDownloadResult());
			app.vault.getAbstractFileByPath.mockReturnValue(changedFile);

			await expect(internals.executeDownload(createPlanItem('download', {
				expectedLocalMtime: 654,
				expectedLocalSize: 11,
			}))).rejects.toThrow('Local file notes/test.md changed since planning. Skipping download.');
			expect(writeSpy).not.toHaveBeenCalled();
		});

		it('does not overwrite a file that appeared after planning', async () => {
			const { internals, addFile, s3Provider, app } = createExecutorContext();
			const newFile = addFile('notes/test.md', 'new local');
			const writeSpy = vi.spyOn(internals, 'writeLocalFile').mockResolvedValue(newFile);
			s3Provider.downloadFileWithMetadata.mockResolvedValue(createDownloadResult());
			app.vault.getAbstractFileByPath.mockReturnValue(newFile);

			await expect(internals.executeDownload(createPlanItem('download', {
				expectLocalAbsent: true,
			}))).rejects.toThrow('Local file notes/test.md appeared since planning. Skipping download.');
			expect(writeSpy).not.toHaveBeenCalled();
		});
	});

	// Routed through a port that actually separates hidden storage from the
	// index, so these fail if the executor ever stops going through the port.
	describe('hidden paths', () => {
		function createHiddenContext() {
			const index = new Map<string, VaultEntry>();
			const vault = createFakeVault(index);
			const s3Provider: MockS3Provider = {
				headObject: vi.fn(),
				uploadFile: vi.fn(),
				copyObject: vi.fn(),
				downloadFileWithMetadata: vi.fn(),
				deleteFile: vi.fn(),
				testConnection: vi.fn(),
			};
			const journal: MockJournal = {
				setStateRecord: vi.fn().mockResolvedValue(undefined),
				deleteStateRecord: vi.fn().mockResolvedValue(undefined),
				setConflict: vi.fn().mockResolvedValue(undefined),
				deleteConflict: vi.fn().mockResolvedValue(undefined),
				getAllConflicts: vi.fn().mockResolvedValue([]),
				withBatch: vi.fn((op: () => Promise<unknown>) => op()),
			};
			const executor = new SyncExecutor(vault, s3Provider as never, journal as never);
			return {
				vault,
				s3Provider,
				journal,
				internals: executor as unknown as ExecutorInternals,
			};
		}

		it('writes a downloaded hidden file through the adapter route', async () => {
			const { internals, vault, s3Provider, journal } = createHiddenContext();
			s3Provider.downloadFileWithMetadata.mockResolvedValue({
				content: encode('skill body'),
				etag: 'remote-etag',
			});
			mockedFingerprint.mockResolvedValue('hidden-fingerprint');

			await internals.executeDownload(createPlanItem('download', {
				path: '.claude/skills/qmd/SKILL.md',
				expectLocalAbsent: true,
			}));

			expect(vault.hiddenWrites).toEqual(['.claude/skills/qmd/SKILL.md']);
			expect(journal.setStateRecord).toHaveBeenCalledWith(expect.objectContaining({
				path: '.claude/skills/qmd/SKILL.md',
				contentFingerprint: 'hidden-fingerprint',
			}));
		});

		it('trashes a remotely deleted hidden file through the adapter route', async () => {
			const { internals, vault, journal } = createHiddenContext();
			vault.addHidden('.claude/skills/qmd/SKILL.md');

			await internals.executeDeleteLocal(createPlanItem('delete-local', {
				path: '.claude/skills/qmd/SKILL.md',
			}));

			expect(vault.hiddenTrashed).toEqual(['.claude/skills/qmd/SKILL.md']);
			expect(journal.deleteStateRecord).toHaveBeenCalledWith('.claude/skills/qmd/SKILL.md');
		});

		it('does not resolve a hidden path from the visible index', async () => {
			const { internals, vault } = createHiddenContext();

			await expect(internals.executeUpload(createPlanItem('upload', {
				path: '.claude/skills/qmd/SKILL.md',
			}))).rejects.toThrow('File not found for upload');
			expect(vault.hiddenWrites).toEqual([]);
		});
	});

	describe('executeDeleteLocal', () => {
		it('trashes an existing local file and clears journal entries', async () => {
			const { internals, app, addFile, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'delete me');
			app.vault.getAbstractFileByPath.mockReturnValue(file);

			await internals.executeDeleteLocal(createPlanItem('delete-local', {
				expectedLocalMtime: 200,
				expectedLocalSize: 9,
			}));

			expect(app.fileManager.trashFile).toHaveBeenCalledWith(file);
			expect(journal.deleteStateRecord).toHaveBeenCalledWith('notes/test.md');
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});

		it('does not throw when the local file is already absent', async () => {
			const { internals, app, journal } = createExecutorContext();
			app.vault.getAbstractFileByPath.mockReturnValue(null);

			await expect(internals.executeDeleteLocal(createPlanItem('delete-local'))).resolves.toBeUndefined();
			expect(app.fileManager.trashFile).not.toHaveBeenCalled();
			expect(journal.deleteStateRecord).toHaveBeenCalledWith('notes/test.md');
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});

		it('does not trash a local file that changed after planning', async () => {
			const { internals, app, addFile } = createExecutorContext();
			const file = addFile('notes/test.md', 'changed', { mtime: 999, size: 7 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);

			await expect(internals.executeDeleteLocal(createPlanItem('delete-local', {
				expectedLocalMtime: 200,
				expectedLocalSize: 9,
			}))).rejects.toThrow('Local file notes/test.md changed since planning. Skipping delete.');
			expect(app.fileManager.trashFile).not.toHaveBeenCalled();
		});
	});

	describe('executeDeleteRemote', () => {
		it('deletes the remote file with an atomic ETag precondition', async () => {
			const { internals, s3Provider, journal } = createExecutorContext();

			await internals.executeDeleteRemote(createPlanItem('delete-remote', { expectedRemoteEtag: 'expected-etag' }));

			expect(s3Provider.headObject).not.toHaveBeenCalled();
			expect(s3Provider.deleteFile).toHaveBeenCalledWith('notes/test.md', 'expected-etag');
			expect(journal.deleteStateRecord).toHaveBeenCalledWith('notes/test.md');
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});

		it('deletes directly when there is no expected remote ETag', async () => {
			const { internals, s3Provider } = createExecutorContext();

			await internals.executeDeleteRemote(createPlanItem('delete-remote'));

			expect(s3Provider.headObject).not.toHaveBeenCalled();
			expect(s3Provider.deleteFile).toHaveBeenCalledWith('notes/test.md', undefined);
		});
	});

	describe('executeRenameRemote', () => {
		it('copies server-side, deletes old key conditionally, and swaps journal baseline', async () => {
			const { internals, app, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/new.md', 'same body', { mtime: 500, size: 9 });
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			s3Provider.copyObject.mockResolvedValue('copied-etag');

			await internals.executeRenameRemote(createPlanItem('rename-remote', {
				path: 'notes/new.md',
				renameFromPath: 'notes/old.md',
				renameFromRemoteKey: 'notes/old.md',
				renameFromEtag: 'old-etag',
				localFingerprint: 'sha256:same',
				expectedLocalMtime: 500,
				expectedLocalSize: 9,
			}));

			expect(s3Provider.copyObject).toHaveBeenCalledWith('notes/old.md', 'notes/new.md', {
				copySourceIfMatch: 'old-etag',
				ifNoneMatch: '*',
				metadata: { 'obsidian-fingerprint': 'sha256:same' },
			});
			expect(s3Provider.deleteFile).toHaveBeenCalledWith('notes/old.md', 'old-etag');
			expect(journal.deleteStateRecord).toHaveBeenCalledWith('notes/old.md');
			expect(journal.setStateRecord).toHaveBeenCalledWith({
				path: 'notes/new.md',
				contentFingerprint: 'sha256:same',
				localMtime: 500,
				localSize: 9,
				remoteEtag: 'copied-etag',
			});
		});
	});

	describe('executeConflict', () => {
		it('keeps local file in place and writes REMOTE_ artifact for both conflicts', async () => {
			const { internals, addFile, s3Provider, journal } = createExecutorContext();
			const file = addFile('notes/test.md', 'local body');
			const writeSpy = vi.spyOn(internals, 'writeLocalFile').mockResolvedValue(file);
			s3Provider.downloadFileWithMetadata.mockResolvedValue(createDownloadResult({ content: encode('remote body') }));

			await internals.executeConflict(createPlanItem('conflict', {
				conflictMode: 'both',
				conflictArtifactPath: 'notes/REMOTE_test.md',
				expectedLocalMtime: 200,
				expectedLocalSize: 10,
			}));

			expect(writeSpy.mock.calls[0]?.slice(0, 2)).toEqual(['notes/REMOTE_test.md', encode('remote body')]);
			expect(journal.setConflict).toHaveBeenCalledWith(expect.objectContaining({
				path: 'notes/test.md',
				mode: 'both',
				remoteArtifactPath: 'notes/REMOTE_test.md',
				remoteEtag: 'remote-etag',
			}));
			// Conflict record must be durable before REMOTE_ hits disk.
			expect(journal.setConflict.mock.invocationCallOrder[0]!).toBeLessThan(
				writeSpy.mock.invocationCallOrder[0]!,
			);
		});

		it('refuses to overwrite a file that appeared at the REMOTE_ path since planning', async () => {
			const { internals, addFile, app, journal } = createExecutorContext();
			addFile('notes/test.md', 'local body');
			addFile('notes/REMOTE_test.md', 'someone else');

			await expect(internals.executeConflict(createPlanItem('conflict', {
				conflictMode: 'both',
				conflictArtifactPath: 'notes/REMOTE_test.md',
			}))).rejects.toThrow('appeared since planning');

			expect(app.vault.modifyBinary).not.toHaveBeenCalled();
			expect(journal.setConflict).not.toHaveBeenCalled();
		});

		it('does not record conflict when the remote download fails', async () => {
			const { internals, addFile, s3Provider, journal } = createExecutorContext();
			addFile('notes/test.md', 'local body');
			s3Provider.downloadFileWithMetadata.mockRejectedValue(new Error('network down'));

			await expect(internals.executeConflict(createPlanItem('conflict', {
				conflictMode: 'both',
				conflictArtifactPath: 'notes/REMOTE_test.md',
			}))).rejects.toThrow('network down');

			expect(journal.setConflict).not.toHaveBeenCalled();
		});

		it('does not record conflict when the local file changed after planning', async () => {
			const { internals, addFile, journal } = createExecutorContext();
			addFile('notes/test.md', 'changed', { mtime: 999, size: 7 });

			await expect(internals.executeConflict(createPlanItem('conflict', {
				conflictMode: 'local-only',
				expectedLocalMtime: 200,
				expectedLocalSize: 10,
			}))).rejects.toThrow('Local file notes/test.md changed since planning. Skipping conflict.');
			expect(journal.setConflict).not.toHaveBeenCalled();
		});

		it('does not record conflict when the local file disappeared', async () => {
			const { internals, app, journal } = createExecutorContext();
			app.vault.getAbstractFileByPath.mockReturnValue(null);

			await expect(internals.executeConflict(createPlanItem('conflict', {
				conflictMode: 'local-only',
				expectedLocalMtime: 200,
				expectedLocalSize: 10,
			}))).rejects.toThrow('Local file notes/test.md changed since planning. Skipping conflict.');
			expect(journal.setConflict).not.toHaveBeenCalled();
		});

		it('keeps local file in place without artifacts for local-only conflicts', async () => {
			const { internals, addFile, s3Provider, journal } = createExecutorContext();
			addFile('test.md', 'local body');

			await internals.executeConflict(createPlanItem('conflict', {
				path: 'test.md',
				conflictMode: 'local-only',
			}));

			expect(s3Provider.downloadFileWithMetadata).not.toHaveBeenCalled();
			expect(journal.setConflict).toHaveBeenCalledWith(expect.objectContaining({
				path: 'test.md',
				mode: 'local-only',
				remoteArtifactPath: undefined,
			}));
		});

		it('creates only a REMOTE_ artifact for remote-only conflicts', async () => {
			const { internals, app, s3Provider, journal } = createExecutorContext();
			const writeSpy = vi.spyOn(internals, 'writeLocalFile').mockResolvedValue({ path: 'images/REMOTE_test.png', stat: { mtime: 1, size: 3 } });
			app.vault.getAbstractFileByPath.mockReturnValue(null);
			s3Provider.downloadFileWithMetadata.mockResolvedValue(createDownloadResult({ content: new Uint8Array([7, 8, 9]) }));

			await internals.executeConflict(createPlanItem('conflict', {
				path: 'images/test.png',
				conflictMode: 'remote-only',
				conflictArtifactPath: 'images/REMOTE_test.png',
			}));

			expect(writeSpy.mock.calls[0]?.slice(0, 2)).toEqual(['images/REMOTE_test.png', new Uint8Array([7, 8, 9])]);
			expect(journal.setConflict).toHaveBeenCalledWith(expect.objectContaining({
				path: 'images/test.png',
				mode: 'remote-only',
				remoteArtifactPath: 'images/REMOTE_test.png',
				remoteEtag: 'remote-etag',
			}));
		});
	});

	describe('executeForget', () => {
		it('removes state and conflict records for forgotten paths', async () => {
			const { internals, journal } = createExecutorContext();

			await internals.executeForget(createPlanItem('forget'));

			expect(journal.deleteStateRecord).toHaveBeenCalledWith('notes/test.md');
			expect(journal.deleteConflict).toHaveBeenCalledWith('notes/test.md');
		});
	});

	describe('writeLocalFile', () => {
		it('modifies an existing file in place', async () => {
			const { internals, app, addFile } = createExecutorContext();
			const file = addFile('notes/test.png', new Uint8Array([1]));
			const buffer = new ArrayBuffer(3);
			app.vault.getAbstractFileByPath.mockReturnValue(file);
			mockedToArrayBuffer.mockReturnValue(buffer);

			await internals.writeLocalFile('notes/test.png', new Uint8Array([1, 2, 3]));

			expect(mockedToArrayBuffer).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
			expect(app.vault.modifyBinary).toHaveBeenCalledWith(file, buffer);
		});

		it('creates a new file after ensuring parent folders', async () => {
			const { internals, app } = createExecutorContext();
			const ensureSpy = vi.spyOn(internals, 'ensureParentFolders').mockResolvedValue(undefined);
			const buffer = new ArrayBuffer(2);
			app.vault.getAbstractFileByPath.mockReturnValue(null);
			mockedToArrayBuffer.mockReturnValue(buffer);

			await internals.writeLocalFile('images/new.png', new Uint8Array([4, 5]));

			expect(ensureSpy).toHaveBeenCalledWith('images/new.png');
			expect(app.vault.createBinary).toHaveBeenCalledWith('images/new.png', buffer);
		});
	});

	describe('ensureParentFolders', () => {
		it('creates a nested folder structure when parent folders are missing', async () => {
			const { internals, app, vaultEntries } = createExecutorContext();
			app.vault.getAbstractFileByPath.mockImplementation((path: string) => vaultEntries.get(path) ?? null);

			await internals.ensureParentFolders('a/b/c.md');

			expect(app.vault.createFolder).toHaveBeenNthCalledWith(1, 'a');
			expect(app.vault.createFolder).toHaveBeenNthCalledWith(2, 'a/b');
		});

		it('skips folders that already exist', async () => {
			const { internals, addFolder, app, vaultEntries } = createExecutorContext();
			addFolder('a');
			app.vault.getAbstractFileByPath.mockImplementation((path: string) => vaultEntries.get(path) ?? null);

			await internals.ensureParentFolders('a/b/c.md');

			expect(app.vault.createFolder).toHaveBeenCalledTimes(1);
			expect(app.vault.createFolder).toHaveBeenCalledWith('a/b');
		});

		it('continues when another write creates the folder first', async () => {
			const { internals, app, vaultEntries } = createExecutorContext();
			app.vault.getAbstractFileByPath.mockImplementation((path: string) => vaultEntries.get(path) ?? null);
			app.vault.createFolder.mockImplementationOnce(async (path: string) => {
				const folder = new TestTFolder(path);
				vaultEntries.set(path, folder);
				throw new Error('Folder already exists');
			});

			await internals.ensureParentFolders('a/b.md');

			expect(app.vault.createFolder).toHaveBeenCalledWith('a');
		});

		it('does nothing for root-level files', async () => {
			const { internals, app } = createExecutorContext();

			await internals.ensureParentFolders('root.md');

			expect(app.vault.createFolder).not.toHaveBeenCalled();
		});
	});

	describe('toSyncError', () => {
		it('converts Error objects into recoverable SyncError values', () => {
			const { internals } = createExecutorContext();
			const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

			const error = internals.toSyncError('notes/test.md', 'upload', new Error('broken'));

			expect(error).toEqual({
				path: 'notes/test.md',
				action: 'upload',
				message: 'broken',
				recoverable: true,
			});
			expect(consoleErrorSpy).toHaveBeenCalledWith('[S3 Sync] upload failed for notes/test.md: broken');

			consoleErrorSpy.mockRestore();
		});

		it('uses a generic message for non-Error throwables', () => {
			const { internals } = createExecutorContext();
			const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

			const error = internals.toSyncError('notes/test.md', 'download', 'unexpected');

			expect(error.message).toBe('Unknown error');
			expect(consoleErrorSpy).toHaveBeenCalledWith('[S3 Sync] download failed for notes/test.md: Unknown error');

			consoleErrorSpy.mockRestore();
		});
	});

});
