import { App, DataAdapter, TAbstractFile, TFile } from 'obsidian';
import { VaultEntry, VaultFile, VaultFolder, VaultLike } from '../types';
import { isHiddenPath } from '../utils/paths';
import { hiddenRoots, isNeverSyncable } from './hiddenPaths';

/** Config trees are shallow; this only exists to stop a symlink cycle. */
const MAX_HIDDEN_DEPTH = 16;

export function createObsidianVault(app: App, pluginId = 's3-sync'): VaultLike {
	const vault = app.vault;
	const adapter: DataAdapter = vault.adapter;

	function asTFile(file: VaultFile): TFile {
		if (!(file instanceof TFile)) {
			throw new Error(`Vault entry is not an Obsidian file: ${file.path}`);
		}
		return file;
	}

	function asTAbstractFile(entry: VaultEntry): TAbstractFile {
		if (!(entry instanceof TAbstractFile)) {
			throw new Error(`Vault entry does not belong to this vault: ${entry.path}`);
		}
		return entry;
	}

	function toVaultFile(path: string, stat: { mtime: number; size: number }): VaultFile {
		return { path, stat: { mtime: stat.mtime, size: stat.size } };
	}

	function pluginFilePath(relativePath: string): string {
		const dir = `${vault.configDir}/plugins/${pluginId}`;
		return `${dir}/${relativePath}`;
	}

	async function walkHidden(directory: string, found: VaultFile[], depth: number): Promise<void> {
		if (depth > MAX_HIDDEN_DEPTH) {
			throw new Error(
				`Hidden path nesting exceeds ${MAX_HIDDEN_DEPTH} levels at ${directory}. `
				+ 'Sync aborted rather than treating the deeper files as deleted.',
			);
		}

		const listing = await adapter.list(directory);
		const stats = await Promise.all(listing.files.map((filePath) => adapter.stat(filePath)));
		listing.files.forEach((filePath, index) => {
			const stat = stats[index];
			if (stat?.type === 'file') found.push(toVaultFile(filePath, stat));
		});

		const walkable = listing.folders.filter(
			(folderPath) => !isNeverSyncable(folderPath, vault.configDir),
		);
		for (const folderPath of walkable) {
			await walkHidden(folderPath, found, depth + 1);
		}
	}

	return {
		get configDir(): string {
			return vault.configDir;
		},

		getFiles: (): VaultFile[] => vault.getFiles(),

		getHiddenFiles: async (patterns: string[]): Promise<VaultFile[]> => {
			const found: VaultFile[] = [];
			for (const root of hiddenRoots(patterns)) {
				if (isNeverSyncable(root, vault.configDir)) continue;
				const stat = await adapter.stat(root);
				if (stat?.type !== 'folder') continue;
				await walkHidden(root, found, 1);
			}
			return found;
		},

		getAbstractFileByPath: async (path: string): Promise<VaultEntry | null> => {
			if (!isHiddenPath(path)) {
				return vault.getAbstractFileByPath(path);
			}
			const stat = await adapter.stat(path);
			if (!stat) return null;
			return stat.type === 'file' ? toVaultFile(path, stat) : { path };
		},

		readBinary: (file: VaultFile): Promise<ArrayBuffer> =>
			isHiddenPath(file.path)
				? adapter.readBinary(file.path)
				: vault.readBinary(asTFile(file)),

		modifyBinary: async (file: VaultFile, data: ArrayBuffer): Promise<VaultFile> => {
			if (isHiddenPath(file.path)) {
				await adapter.writeBinary(file.path, data);
				const stat = await adapter.stat(file.path);
				if (!stat || stat.type !== 'file') {
					throw new Error(`Written hidden file not found: ${file.path}`);
				}
				return toVaultFile(file.path, stat);
			}
			const tFile = asTFile(file);
			await vault.modifyBinary(tFile, data);
			return tFile;
		},

		createBinary: async (path: string, data: ArrayBuffer): Promise<VaultFile> => {
			if (isHiddenPath(path)) {
				await adapter.writeBinary(path, data);
				const stat = await adapter.stat(path);
				if (!stat || stat.type !== 'file') {
					throw new Error(`Created hidden file not found: ${path}`);
				}
				return toVaultFile(path, stat);
			}
			return await vault.createBinary(path, data);
		},

		createFolder: async (path: string): Promise<VaultFolder> => {
			if (!isHiddenPath(path)) {
				return vault.createFolder(path);
			}
			await adapter.mkdir(path);
			return { path };
		},

		rename: async (entry: VaultEntry, newPath: string): Promise<void> => {
			if (isHiddenPath(entry.path) || isHiddenPath(newPath)) {
				await adapter.rename(entry.path, newPath);
				return;
			}
			await vault.rename(asTAbstractFile(entry), newPath);
		},

		trashFile: async (file: VaultFile): Promise<void> => {
			if (isHiddenPath(file.path)) {
				await adapter.trashLocal(file.path);
				return;
			}
			await app.fileManager.trashFile(asTFile(file));
		},

		readPluginFile: async (relativePath: string): Promise<string | null> => {
			const fullPath = pluginFilePath(relativePath);
			if (!(await adapter.exists(fullPath))) return null;
			return await adapter.read(fullPath);
		},

		writePluginFile: async (relativePath: string, content: string): Promise<void> => {
			const dir = `${vault.configDir}/plugins/${pluginId}`;
			if (!(await adapter.exists(dir))) {
				await adapter.mkdir(dir);
			}
			const fullPath = pluginFilePath(relativePath);
			const tmpPath = `${fullPath}.tmp`;
			await adapter.write(tmpPath, content);
			try {
				await adapter.rename(tmpPath, fullPath);
			} catch {
				// Platforms where rename cannot overwrite an existing file.
				if (await adapter.exists(fullPath)) {
					await adapter.remove(fullPath);
				}
				await adapter.rename(tmpPath, fullPath);
			}
		},
	};
}
