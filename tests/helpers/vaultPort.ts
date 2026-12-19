import { VaultEntry, VaultFile, VaultLike } from '../../src/types';
import { isHiddenPath } from '../../src/utils/paths';

export interface FakeVault extends VaultLike {
	/** Paths written through the hidden (adapter) route rather than the index. */
	hiddenWrites: string[];
	/** Paths trashed through the hidden route. */
	hiddenTrashed: string[];
	/** Private plugin files stored under `.obsidian/plugins/s3-sync/`. */
	pluginFiles: Map<string, string>;
	addHidden(path: string, mtime?: number, size?: number): VaultFile;
}

export function createFakeVault(index: Map<string, VaultEntry>): FakeVault {
	const hidden = new Map<string, VaultFile>();
	const hiddenWrites: string[] = [];
	const hiddenTrashed: string[] = [];
	const pluginFiles = new Map<string, string>();

	const lookup = (path: string): VaultEntry | null =>
		(isHiddenPath(path) ? hidden.get(path) : index.get(path)) ?? null;

	return {
		hiddenWrites,
		hiddenTrashed,
		pluginFiles,
		configDir: '.obsidian',
		addHidden(path, mtime = 100, size = 10) {
			const file: VaultFile = { path, stat: { mtime, size } };
			hidden.set(path, file);
			return file;
		},
		getFiles: () => [...index.values()].filter((entry): entry is VaultFile => 'stat' in entry),
		getHiddenFiles: () => Promise.resolve([...hidden.values()]),
		getAbstractFileByPath: (path) => Promise.resolve(lookup(path)),
		readBinary: () => Promise.resolve(new ArrayBuffer(0)),
		modifyBinary: (file) => {
			if (isHiddenPath(file.path)) hiddenWrites.push(file.path);
			return Promise.resolve(file);
		},
		createBinary: (path) => {
			const created: VaultFile = { path, stat: { mtime: 1, size: 1 } };
			if (isHiddenPath(path)) {
				hiddenWrites.push(path);
				hidden.set(path, created);
			} else {
				index.set(path, created);
			}
			return Promise.resolve(created);
		},
		createFolder: (path) => Promise.resolve({ path }),
		rename: () => Promise.resolve(),
		trashFile: (file) => {
			if (isHiddenPath(file.path)) {
				hiddenTrashed.push(file.path);
				hidden.delete(file.path);
			}
			return Promise.resolve();
		},
		readPluginFile: (relativePath) => Promise.resolve(pluginFiles.get(relativePath) ?? null),
		writePluginFile: (relativePath, content) => {
			pluginFiles.set(relativePath, content);
			return Promise.resolve();
		},
	};
}
