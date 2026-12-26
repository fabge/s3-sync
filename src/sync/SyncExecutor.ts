/** Executes sync plans and writes journal state only after S3/vault operations succeed. */

import { isVaultFile, isVaultFolder } from '../vault/entries';
import {
	ConflictMode,
	SyncAction,
	SyncError,
	SyncPlanItem,
	SyncProgressCallback,
	SyncResult,
	SyncStateRecord,
	VaultEntry,
	VaultFile,
	VaultLike,
} from '../types';
import { readVaultFile, toArrayBuffer } from '../utils/vaultFiles';
import { fingerprint } from '../utils/fingerprint';
import { S3Provider } from '../storage/S3Provider';
import { SyncJournal } from './SyncJournal';

const MAX_CONCURRENCY = 4;
const FAILURES_PER_CONNECTION_CHECK = 3;
const MAX_CONSECUTIVE_FAILURES = 50;

export class SyncExecutor {
	constructor(
		private vault: VaultLike,
		private s3Provider: S3Provider,
		private journal: SyncJournal,
	) {}

	async execute(plan: SyncPlanItem[], onProgress?: SyncProgressCallback): Promise<SyncResult> {
		const result: SyncResult = {
			completedAt: 0,
			filesUploaded: 0,
			filesDownloaded: 0,
			filesDeleted: 0,
			conflicts: [],
			errors: [],
		};

		let uncheckedFailures = 0;
		let consecutiveFailures = 0;
		let stopped = false;
		let completed = 0;
		let planIndex = 0;
		const inFlight = new Set<Promise<void>>();
		const reportProgress = (): void => {
			try {
				onProgress?.({ phase: 'syncing', completed, total: plan.length });
			} catch (error) {
				console.error('[S3 Sync] Progress update failed:', error);
			}
		};

		const runLoop = async (): Promise<void> => {
			if (plan.length > 0) reportProgress();
			while (planIndex < plan.length || inFlight.size > 0) {
				if (!stopped && uncheckedFailures >= FAILURES_PER_CONNECTION_CHECK) {
					uncheckedFailures = 0;
					stopped = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES || !(await this.isS3Reachable());
				}
				while (
					inFlight.size < MAX_CONCURRENCY &&
					planIndex < plan.length &&
					!stopped
				) {
					const item = plan[planIndex]!;
					planIndex++;

					const promise = this.executeItem(item, result)
						.then(() => {
							consecutiveFailures = 0;
						})
						.catch((error: unknown) => {
							uncheckedFailures++;
							consecutiveFailures++;
							result.errors.push(this.toSyncError(item.path, item.action, error));
						})
						.finally(() => {
							completed++;
							inFlight.delete(promise);
							reportProgress();
						});

					inFlight.add(promise);
				}

				if (inFlight.size > 0) {
					await Promise.race(inFlight);
				} else {
					break;
				}
			}
		};

		await this.journal.withBatch(runLoop);

		const remaining = plan.length - planIndex;
		if (remaining > 0) {
			result.errors.push({
				path: '',
				action: 'skip',
				message: `Sync stopped after repeated failures; ${remaining} change(s) were not attempted.`,
				recoverable: true,
			});
		}

		result.conflicts = await this.journal.getAllConflicts();
		result.completedAt = Date.now();
		return result;
	}

	/** Distinguishes a few broken files, which must not hold up the rest, from an outage. */
	private async isS3Reachable(): Promise<boolean> {
		try {
			await this.s3Provider.testConnection();
			return true;
		} catch {
			return false;
		}
	}

	private async executeItem(item: SyncPlanItem, result: SyncResult): Promise<void> {
		switch (item.action) {
			case 'adopt':
				await this.executeAdopt(item);
				break;
			case 'upload':
				await this.executeUpload(item);
				result.filesUploaded++;
				break;
			case 'download':
				await this.executeDownload(item);
				result.filesDownloaded++;
				break;
			case 'delete-local':
				await this.executeDeleteLocal(item);
				result.filesDeleted++;
				break;
			case 'delete-remote':
				await this.executeDeleteRemote(item);
				result.filesDeleted++;
				break;
			case 'rename-remote':
				await this.executeRenameRemote(item);
				result.filesUploaded++;
				result.filesDeleted++;
				break;
			case 'conflict':
				await this.executeConflict(item);
				break;
			case 'forget':
				await this.executeForget(item);
				break;
			case 'skip':
				break;
		}
	}

	/** Record baseline for already-identical files without redundant HEAD/re-hash. */
	private async executeAdopt(item: SyncPlanItem): Promise<void> {
		const localPath = item.localPath ?? item.path;
		const localFile = await this.vault.getAbstractFileByPath(localPath);
		this.assertLocalUnchanged(item, 'adopt', localFile);
		if (!isVaultFile(localFile)) {
			throw new Error(`Local file disappeared during adopt: ${item.path}`);
		}

		let etag = item.expectedRemoteEtag;
		if (!etag) {
			const head = await this.s3Provider.headObject(item.remoteKey ?? item.path);
			if (!head) {
				throw new Error(`Remote file disappeared during adopt: ${item.path}`);
			}
			etag = head.etag;
		}

		const contentFingerprint = item.localFingerprint
			?? await fingerprint(await readVaultFile(this.vault, localFile));

		const record: SyncStateRecord = {
			path: item.path,
			contentFingerprint,
			localMtime: localFile.stat.mtime,
			localSize: localFile.stat.size,
			remoteEtag: etag,
		};

		await this.journal.setStateRecord(record);
		await this.journal.deleteConflict(item.path);
	}

	/** Conditional headers guard create-only / update-only uploads. */
	private async executeUpload(item: SyncPlanItem): Promise<void> {
		const localPath = item.localPath ?? item.path;
		const file = await this.vault.getAbstractFileByPath(localPath);
		if (!isVaultFile(file)) {
			throw new Error(`File not found for upload: ${item.path}`);
		}

		this.assertLocalUnchanged(item, 'upload', file);
		const localMtime = file.stat.mtime;
		const localSize = file.stat.size;
		const content = await readVaultFile(this.vault, file);
		const contentFingerprint = await fingerprint(content);

		// If the remote object was stored under a legacy NFD key, write canonical NFC
		// and clean up the old NFD key after upload succeeds.
		const replacingLegacyNfdKey = item.remoteKey !== undefined && item.remoteKey !== item.path;
		const uploadOptions: Parameters<S3Provider['uploadFile']>[2] = {
			ifMatch: (item.expectRemoteAbsent || replacingLegacyNfdKey) ? undefined : item.expectedRemoteEtag,
			ifNoneMatch: (item.expectRemoteAbsent || replacingLegacyNfdKey) ? '*' : undefined,
			metadata: {
				'obsidian-fingerprint': contentFingerprint,
			},
		};
		if (/^sha256:[0-9a-f]{64}$/.test(contentFingerprint)) {
			uploadOptions.payloadHash = contentFingerprint.slice(7);
		}
		const etag = await this.s3Provider.uploadFile(item.path, content, uploadOptions);

		if (replacingLegacyNfdKey && item.remoteKey) {
			await this.s3Provider.deleteFile(item.remoteKey, item.expectedRemoteEtag);
		}

		const record: SyncStateRecord = {
			path: item.path,
			contentFingerprint,
			localMtime,
			localSize,
			remoteEtag: etag,
		};

		await this.journal.setStateRecord(record);
		await this.journal.deleteConflict(item.path);
	}

	private async executeDownload(item: SyncPlanItem): Promise<void> {
		const downloaded = await this.s3Provider.downloadFileWithMetadata(item.remoteKey ?? item.path);
		if (!downloaded) {
			throw new Error(`Remote file disappeared during sync: ${item.path}`);
		}

		const localPath = item.localPath ?? item.path;
		const existing = await this.vault.getAbstractFileByPath(localPath);
		this.assertLocalUnchanged(item, 'download', existing);
		const localFile = await this.writeLocalFile(localPath, downloaded.content, existing);

		const record: SyncStateRecord = {
			path: item.path,
			contentFingerprint: await fingerprint(downloaded.content),
			localMtime: localFile.stat.mtime,
			localSize: localFile.stat.size,
			remoteEtag: downloaded.etag,
		};

		await this.journal.setStateRecord(record);
		await this.journal.deleteConflict(item.path);
	}

	private async executeDeleteLocal(item: SyncPlanItem): Promise<void> {
		const localPath = item.localPath ?? item.path;
		const file = await this.vault.getAbstractFileByPath(localPath);
		if (isVaultFile(file)) {
			this.assertLocalUnchanged(item, 'delete', file);
			await this.vault.trashFile(file);
		}

		await this.journal.deleteStateRecord(item.path);
		await this.journal.deleteConflict(item.path);
	}

	private async executeDeleteRemote(item: SyncPlanItem): Promise<void> {
		await this.s3Provider.deleteFile(item.remoteKey ?? item.path, item.expectedRemoteEtag);
		await this.journal.deleteStateRecord(item.path);
		await this.journal.deleteConflict(item.path);
	}

	/** Server-side copy + conditional delete of old key for local renames. */
	private async executeRenameRemote(item: SyncPlanItem): Promise<void> {
		const sourcePath = item.renameFromPath;
		const sourceKey = item.renameFromRemoteKey ?? sourcePath;
		if (!sourcePath || !sourceKey) {
			throw new Error(`Missing rename source for ${item.path}`);
		}

		const localPath = item.localPath ?? item.path;
		const file = await this.vault.getAbstractFileByPath(localPath);
		if (!isVaultFile(file)) {
			throw new Error(`File not found for rename: ${item.path}`);
		}
		this.assertLocalUnchanged(item, 'rename', file);

		const contentFingerprint = item.localFingerprint
			?? await fingerprint(await readVaultFile(this.vault, file));

		const etag = await this.s3Provider.copyObject(sourceKey, item.path, {
			copySourceIfMatch: item.renameFromEtag,
			ifNoneMatch: '*',
			metadata: {
				'obsidian-fingerprint': contentFingerprint,
			},
		});

		await this.s3Provider.deleteFile(sourceKey, item.renameFromEtag);

		await this.journal.deleteStateRecord(sourcePath);
		await this.journal.deleteConflict(sourcePath);
		await this.journal.setStateRecord({
			path: item.path,
			contentFingerprint,
			localMtime: file.stat.mtime,
			localSize: file.stat.size,
			remoteEtag: etag,
		});
		await this.journal.deleteConflict(item.path);
	}

	/**
	 * Non-destructive conflict handling:
	 * - Local file stays untouched at its original path (no broken wikilinks or closed tabs).
	 * - For `both` and `remote-only`, the remote version is saved beside it at the planner's `REMOTE_` path.
	 * - For `local-only`, the local file stays in place and the conflict is resolved via the modal.
	 */
	private async executeConflict(item: SyncPlanItem): Promise<void> {
		const mode: ConflictMode = item.conflictMode ?? 'both';
		const remoteArtifactPath = item.conflictArtifactPath;

		if (mode !== 'local-only') {
			if (!remoteArtifactPath) {
				throw new Error(`Missing conflict copy path for ${item.path}`);
			}
			if (!item.replaceConflictArtifact && await this.vault.getAbstractFileByPath(remoteArtifactPath)) {
				throw new Error(`File ${remoteArtifactPath} appeared since planning. Skipping conflict.`);
			}
		}

		if (mode === 'both' || mode === 'local-only') {
			const localPath = item.localPath ?? item.path;
			const file = await this.vault.getAbstractFileByPath(localPath);
			this.assertLocalUnchanged(item, 'conflict', file);
			if (!isVaultFile(file)) {
				throw new Error(`File not found for conflict: ${item.path}`);
			}
		}

		let downloaded: Awaited<ReturnType<S3Provider['downloadFileWithMetadata']>> = null;
		let remoteEtag = item.expectedRemoteEtag;
		let remoteFingerprint: string | undefined;

		if (mode === 'both' || mode === 'remote-only') {
			downloaded = await this.s3Provider.downloadFileWithMetadata(item.remoteKey ?? item.path);
			if (downloaded) {
				remoteEtag = downloaded.etag;
				remoteFingerprint = downloaded.fingerprint ?? await fingerprint(downloaded.content);
			}
		}

		// Two-phase conflict commit: persist `artifactWritten: false` BEFORE writing
		// REMOTE_ to disk, then flip to `true` afterwards. A crash in between leaves
		// `artifactWritten: false` so the next sync re-runs the conflict instead of
		// treating the missing/partial REMOTE_ file as user-resolved.
		const record = {
			path: item.path,
			mode,
			remoteArtifactPath: downloaded ? remoteArtifactPath : undefined,
			artifactWritten: downloaded ? false : undefined,
			remoteEtag,
			remoteFingerprint,
		};
		await this.journal.setConflict(record);

		if (downloaded && remoteArtifactPath) {
			try {
				await this.writeLocalFile(remoteArtifactPath, downloaded.content);
			} catch (error) {
				await this.journal.deleteConflict(item.path);
				throw error;
			}
			await this.journal.setConflict({
				...record,
				artifactWritten: true,
			});
		}
	}

	private async executeForget(item: SyncPlanItem): Promise<void> {
		await this.journal.deleteStateRecord(item.path);
		await this.journal.deleteConflict(item.path);
	}

	private async writeLocalFile(
		path: string,
		content: Uint8Array,
		known?: VaultEntry | null,
	): Promise<VaultFile> {
		const existingFile = known !== undefined
			? known
			: await this.vault.getAbstractFileByPath(path);
		if (isVaultFile(existingFile)) {
			return await this.vault.modifyBinary(existingFile, toArrayBuffer(content));
		}

		await this.ensureParentFolders(path);
		return await this.vault.createBinary(path, toArrayBuffer(content));
	}

	private async ensureParentFolders(path: string): Promise<void> {
		const parts = path.split('/');
		parts.pop();
		if (parts.length === 0) return;

		let currentPath = '';
		for (const part of parts) {
			currentPath = currentPath ? `${currentPath}/${part}` : part;
			const existing = await this.vault.getAbstractFileByPath(currentPath);
			if (existing) {
				if (!isVaultFolder(existing)) {
					throw new Error(`Parent path is not a folder: ${currentPath}`);
				}
				continue;
			}

			try {
				await this.vault.createFolder(currentPath);
			} catch (error) {
				if (isVaultFolder(await this.vault.getAbstractFileByPath(currentPath))) {
					continue;
				}
				throw error;
			}
		}
	}

	private assertLocalUnchanged(
		item: SyncPlanItem,
		operation: string,
		file: VaultEntry | null,
	): void {
		if (item.expectLocalAbsent) {
			if (isVaultFile(file)) {
				throw new Error(`Local file ${item.path} appeared since planning. Skipping ${operation}.`);
			}
			return;
		}

		if (item.expectedLocalMtime === undefined || item.expectedLocalSize === undefined) {
			return;
		}

		if (!isVaultFile(file)) {
			throw new Error(`Local file ${item.path} changed since planning. Skipping ${operation}.`);
		}

		if (file.stat.mtime !== item.expectedLocalMtime || file.stat.size !== item.expectedLocalSize) {
			throw new Error(`Local file ${item.path} changed since planning. Skipping ${operation}.`);
		}
	}

	private toSyncError(path: string, action: SyncAction, error: unknown): SyncError {
		const message = error instanceof Error ? error.message : 'Unknown error';
		console.error(`[S3 Sync] ${action} failed for ${path}: ${message}`);
		return { path, action, message, recoverable: true };
	}
}
