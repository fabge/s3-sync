import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { VaultEntry, VaultFile, VaultFolder, VaultLike } from '../src/types';
import { toArrayBuffer } from '../src/utils/vaultFiles';
import { hiddenRoots, isNeverSyncable, MAX_HIDDEN_DEPTH } from '../src/vault/hiddenPaths';

export interface NodeVault extends VaultLike {
	/** Refresh the in-memory index of visible vault files before planning. */
	scan(): Promise<void>;
}

/**
 * Filesystem-backed `VaultLike` for headless Node environments (Linux/macOS).
 * Matches ObsidianVault semantics:
 * - `getFiles()` returns visible (non-dot-prefixed) files only.
 * - `getHiddenFiles()` walks allowlisted dot-prefixed roots up to depth 16.
 * - `trashFile()` moves files into `<vault>/.trash/` rather than unlinking.
 * - `writePluginFile()` writes to `.tmp` and atomically renames into place.
 */
export function createNodeVault(
	vaultRoot: string,
	configDir = '.obsidian',
	pluginId = 's3-sync',
): NodeVault {
	const root = path.resolve(vaultRoot);
	let visibleFiles: VaultFile[] = [];

	function resolveVaultPath(vaultPath: string): string {
		const resolved = path.resolve(root, vaultPath);
		if (resolved !== root && !resolved.startsWith(root + path.sep)) {
			throw new Error(`Path escapes vault root: ${vaultPath}`);
		}
		return resolved;
	}

	function toPosix(relativePath: string): string {
		return relativePath.split(path.sep).join('/');
	}

	function pluginFilePath(relativePath: string): string {
		return resolveVaultPath(`${configDir}/plugins/${pluginId}/${relativePath}`);
	}

	async function walkVisible(dir: string, out: VaultFile[]): Promise<void> {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			const full = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				throw new Error(
					`Symlink not supported at ${toPosix(path.relative(root, full))}. `
					+ 'Sync aborted rather than treating it as deleted.',
				);
			}
			if (entry.isDirectory()) {
				await walkVisible(full, out);
			} else if (entry.isFile()) {
				const st = await fs.stat(full);
				out.push({
					path: toPosix(path.relative(root, full)),
					stat: { mtime: Math.floor(st.mtimeMs), size: st.size },
				});
			}
		}
	}

	async function walkHidden(dir: string, out: VaultFile[], depth: number): Promise<void> {
		if (depth > MAX_HIDDEN_DEPTH) {
			throw new Error(
				`Hidden path nesting exceeds ${MAX_HIDDEN_DEPTH} levels at ${toPosix(path.relative(root, dir))}. `
				+ 'Sync aborted rather than treating the deeper files as deleted.',
			);
		}
		const entries = await fs.readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			const rel = toPosix(path.relative(root, full));
			if (isNeverSyncable(rel, configDir)) continue;
			if (entry.isSymbolicLink()) {
				throw new Error(
					`Symlink not supported at ${rel}. `
					+ 'Sync aborted rather than treating it as deleted.',
				);
			}
			if (entry.isDirectory()) {
				await walkHidden(full, out, depth + 1);
			} else if (entry.isFile()) {
				const st = await fs.stat(full);
				out.push({
					path: rel,
					stat: { mtime: Math.floor(st.mtimeMs), size: st.size },
				});
			}
		}
	}

	async function statVaultFile(vaultPath: string): Promise<VaultFile> {
		const st = await fs.stat(resolveVaultPath(vaultPath));
		return {
			path: vaultPath,
			stat: { mtime: Math.floor(st.mtimeMs), size: st.size },
		};
	}

	return {
		get configDir(): string {
			return configDir;
		},

		async scan(): Promise<void> {
			const found: VaultFile[] = [];
			await walkVisible(root, found);
			visibleFiles = found;
		},

		getFiles: (): VaultFile[] => visibleFiles,

		async getHiddenFiles(patterns: string[]): Promise<VaultFile[]> {
			const found: VaultFile[] = [];
			for (const hiddenRoot of hiddenRoots(patterns)) {
				if (isNeverSyncable(hiddenRoot, configDir)) continue;
				const full = resolveVaultPath(hiddenRoot);
				let st;
				try {
					st = await fs.lstat(full);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
					continue;
				}
				if (st.isSymbolicLink()) {
					throw new Error(
						`Symlink not supported at ${hiddenRoot}. `
						+ 'Sync aborted rather than treating it as deleted.',
					);
				}
				if (!st.isDirectory()) continue;
				await walkHidden(full, found, 1);
			}
			return found;
		},

		async getAbstractFileByPath(vaultPath: string): Promise<VaultEntry | null> {
			try {
				const st = await fs.lstat(resolveVaultPath(vaultPath));
				if (st.isSymbolicLink()) return null;
				if (st.isFile()) {
					return { path: vaultPath, stat: { mtime: Math.floor(st.mtimeMs), size: st.size } };
				}
				if (st.isDirectory()) {
					return { path: vaultPath };
				}
				return null;
			} catch {
				return null;
			}
		},

		async readBinary(file: VaultFile): Promise<ArrayBuffer> {
			const buf = await fs.readFile(resolveVaultPath(file.path));
			return toArrayBuffer(buf);
		},

		async modifyBinary(file: VaultFile, data: ArrayBuffer): Promise<VaultFile> {
			const full = resolveVaultPath(file.path);
			await fs.writeFile(full, Buffer.from(data));
			return await statVaultFile(file.path);
		},

		async createBinary(vaultPath: string, data: ArrayBuffer): Promise<VaultFile> {
			const full = resolveVaultPath(vaultPath);
			await fs.mkdir(path.dirname(full), { recursive: true });
			await fs.writeFile(full, Buffer.from(data));
			return await statVaultFile(vaultPath);
		},

		async createFolder(vaultPath: string): Promise<VaultFolder> {
			await fs.mkdir(resolveVaultPath(vaultPath), { recursive: true });
			return { path: vaultPath };
		},

		async rename(entry: VaultEntry, newPath: string): Promise<void> {
			const src = resolveVaultPath(entry.path);
			const dst = resolveVaultPath(newPath);
			await fs.mkdir(path.dirname(dst), { recursive: true });
			await fs.rename(src, dst);
		},

		async trashFile(file: VaultFile): Promise<void> {
			const src = resolveVaultPath(file.path);
			let dst = resolveVaultPath(`.trash/${file.path}`);
			await fs.mkdir(path.dirname(dst), { recursive: true });
			try {
				await fs.access(dst);
				dst = `${dst}.${Date.now()}`;
			} catch {
				// Destination does not exist yet.
			}
			await fs.rename(src, dst);
		},

		async readPluginFile(relativePath: string): Promise<string | null> {
			try {
				return await fs.readFile(pluginFilePath(relativePath), 'utf8');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
				throw error;
			}
		},

		async writePluginFile(relativePath: string, content: string): Promise<void> {
			const fullPath = pluginFilePath(relativePath);
			await fs.mkdir(path.dirname(fullPath), { recursive: true });
			const tmpPath = `${fullPath}.tmp`;
			await fs.writeFile(tmpPath, content, 'utf8');
			await fs.rename(tmpPath, fullPath);
		},
	};
}
