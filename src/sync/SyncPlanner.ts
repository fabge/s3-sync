/** Read-only sync planner with NFC path normalization and rename detection. */

import {
	ConflictRecord,
	DecisionInput,
	LocalClassification,
	RemoteClassification,
	S3HeadResult,
	S3ObjectInfo,
	S3SyncSettings,
	SyncAction,
	SyncPlanItem,
	SyncProgressCallback,
	SyncStateRecord,
	VaultFile,
	VaultLike,
} from '../types';
import { normalizeEntityTag } from '../utils/etags';
import {
	normalizePath,
	normalizePrefix,
	pathSegments,
	remoteToLocal,
} from '../utils/paths';
import { isInSyncScope } from '../vault/hiddenPaths';
import { readVaultFile } from '../utils/vaultFiles';
import { fingerprint } from '../utils/fingerprint';
import { SyncJournal } from './SyncJournal';
import { S3Provider } from '../storage/S3Provider';
import { decide } from './SyncDecisionTable';

interface LocalSnapshot {
	file: VaultFile;
	mtime: number;
	size: number;
}

interface RemoteSnapshot {
	/** Relative key as stored in S3 (may be NFD on legacy buckets). */
	relativeKey: string;
	objectInfo: S3ObjectInfo;
	head?: S3HeadResult;
}

interface PathContext {
	/** Canonical NFC path. */
	path: string;
	local?: LocalSnapshot;
	remote?: RemoteSnapshot;
	baseline?: SyncStateRecord;
	conflict?: ConflictRecord;
	hasConflictArtifacts: boolean;
	localFingerprint?: string;
	remoteFingerprint?: string;
}

export interface SyncPlan {
	items: SyncPlanItem[];
	syncedFileCount: number;
	changedSyncedFileCount: number;
}

/** Case-folded so a chosen name is also free on case-insensitive file systems. */
function occupancyKey(path: string): string {
	return path.toLowerCase();
}

const PLAN_CONCURRENCY = 4;

export class SyncPlanner {
	/** Every known local, remote, and baseline path, including excluded local files. */
	private occupiedPaths = new Set<string>();

	constructor(
		private vault: VaultLike,
		private s3Provider: S3Provider,
		private journal: SyncJournal,
		private settings: S3SyncSettings,
	) {}

	async buildPlan(onProgress?: SyncProgressCallback): Promise<SyncPlan> {
		const contextMap = await this.discoverState();
		const contexts = [...contextMap.values()];
		const items: SyncPlanItem[] = [];
		let syncedFileCount = 0;
		let changedSyncedFileCount = 0;
		let completed = 0;
		const total = contexts.length;

		const reportProgress = (): void => {
			try {
				onProgress?.({ phase: 'scanning', completed, total });
			} catch (error) {
				console.error('[S3 Sync] Progress update failed:', error);
			}
		};

		if (total > 0) reportProgress();

		let nextIndex = 0;
		let aborted = false;

		const worker = async (): Promise<Error | undefined> => {
			while (!aborted) {
				const index = nextIndex++;
				if (index >= total) return undefined;
				const ctx = contexts[index]!;

				try {
					if (ctx.baseline) {
						syncedFileCount++;
					}

					const local = await this.classifyLocal(ctx);
					const remote = await this.classifyRemote(ctx);

					// Both sides may hold the same content when neither matches a baseline, or when a
					// conflict artifact was removed. Different sizes already prove they do not.
					const mayBeIdentical =
						(local === 'L+' && remote === 'R+')
						|| (local === 'LΔ' && remote === 'RΔ')
						|| (ctx.conflict !== undefined && !ctx.hasConflictArtifacts);
					if (mayBeIdentical && ctx.local && ctx.local.size === ctx.remote?.objectInfo.size) {
						await this.computeLocalFingerprint(ctx);
						await this.ensureRemoteFingerprint(ctx);
					}

					const conflictArtifactIncomplete =
						ctx.conflict !== undefined
						&& (ctx.conflict.mode === 'both' || ctx.conflict.mode === 'remote-only')
						&& ctx.conflict.artifactWritten === false;

					const input: DecisionInput = {
						path: ctx.path,
						local,
						remote,
						conflictMode: ctx.conflict?.mode,
						conflictArtifactIncomplete,
						hasConflictArtifacts: ctx.hasConflictArtifacts,
						remoteChangedSinceConflict: this.remoteChangedSinceConflict(ctx),
						localFingerprint: ctx.localFingerprint,
						remoteFingerprint: ctx.remoteFingerprint,
					};

					const item = decide(input);

					if (item.action !== 'skip') {
						if (ctx.local && ctx.local.file.path !== ctx.path) {
							item.localPath = ctx.local.file.path;
						}
						if (ctx.remote) {
							if (ctx.remote.relativeKey !== ctx.path) {
								item.remoteKey = ctx.remote.relativeKey;
							}
							if (ctx.remote.objectInfo.etag) {
								item.expectedRemoteEtag = normalizeEntityTag(ctx.remote.objectInfo.etag);
							}
						} else {
							item.expectRemoteAbsent = true;
						}
						if (ctx.localFingerprint) {
							item.localFingerprint = ctx.localFingerprint;
						}
						this.attachLocalPreconditions(item, ctx);
						if (item.action === 'conflict' && item.conflictMode !== 'local-only') {
							const interruptedPath = conflictArtifactIncomplete
								? ctx.conflict?.remoteArtifactPath
								: undefined;
							item.conflictArtifactPath = interruptedPath ?? this.claimArtifactPath(ctx.path);
							item.replaceConflictArtifact = interruptedPath !== undefined;
						}
						if (ctx.baseline && item.action !== 'adopt' && item.action !== 'forget') {
							changedSyncedFileCount++;
						}
						items.push(item);
					}
				} catch (error) {
					aborted = true;
					return error instanceof Error ? error : new Error(String(error));
				} finally {
					completed++;
					reportProgress();
				}
			}
			return undefined;
		};

		const workerCount = Math.min(PLAN_CONCURRENCY, total);
		const errors = await Promise.all(Array.from({ length: workerCount }, () => worker()));
		const firstError = errors.find((error): error is Error => error !== undefined);
		if (firstError) throw firstError;

		const { mergedItems, renamesDetected } = await this.pairRenames(items, contextMap);
		changedSyncedFileCount = Math.max(0, changedSyncedFileCount - renamesDetected);

		return {
			items: this.sortPlan(mergedItems),
			syncedFileCount,
			changedSyncedFileCount,
		};
	}

	/**
	 * Pair `delete-remote` + brand-new `upload` items with identical content
	 * fingerprints into `rename-remote` (`CopyObject` + conditional `DELETE`).
	 */
	private async pairRenames(
		items: SyncPlanItem[],
		contextMap: Map<string, PathContext>,
	): Promise<{ mergedItems: SyncPlanItem[]; renamesDetected: number }> {
		const deletesByFp = new Map<string, SyncPlanItem[]>();
		const deletedSizes = new Set<number>();
		const newUploads: SyncPlanItem[] = [];

		for (const item of items) {
			if (item.action === 'delete-remote') {
				const ctx = contextMap.get(item.path);
				const fp = ctx?.baseline?.contentFingerprint;
				if (fp && ctx.remote) {
					deletedSizes.add(ctx.remote.objectInfo.size);
					const list = deletesByFp.get(fp) ?? [];
					list.push(item);
					deletesByFp.set(fp, list);
				}
			} else if (item.action === 'upload' && item.expectRemoteAbsent) {
				newUploads.push(item);
			}
		}

		if (deletesByFp.size === 0 || newUploads.length === 0) {
			return { mergedItems: items, renamesDetected: 0 };
		}

		const consumed = new Set<SyncPlanItem>();
		const renames: SyncPlanItem[] = [];

		for (const upload of newUploads) {
			const ctx = contextMap.get(upload.path);
			if (!ctx?.local || !deletedSizes.has(ctx.local.size)) continue;
			const fp = await this.computeLocalFingerprint(ctx);
			upload.localFingerprint = fp;

			const matchingDeletes = deletesByFp.get(fp);
			const deleteItem = matchingDeletes?.shift();
			if (!deleteItem) continue;

			consumed.add(deleteItem);
			consumed.add(upload);
			renames.push({
				path: upload.path,
				action: 'rename-remote',
				localPath: upload.localPath,
				expectRemoteAbsent: true,
				expectedLocalMtime: upload.expectedLocalMtime,
				expectedLocalSize: upload.expectedLocalSize,
				localFingerprint: fp,
				renameFromPath: deleteItem.path,
				renameFromRemoteKey: deleteItem.remoteKey ?? deleteItem.path,
				renameFromEtag: deleteItem.expectedRemoteEtag,
			});
		}

		if (renames.length === 0) {
			return { mergedItems: items, renamesDetected: 0 };
		}

		const mergedItems = items.filter((item) => !consumed.has(item));
		mergedItems.push(...renames);
		return { mergedItems, renamesDetected: renames.length };
	}

	private async discoverState(): Promise<Map<string, PathContext>> {
		this.occupiedPaths.clear();
		const contexts = new Map<string, PathContext>();
		const conflictArtifacts = new Map<string, string>();
		const normalizedPrefix = normalizePrefix(this.settings.prefix);

		const remoteObjectsPromise = this.s3Provider.listObjects();
		const baselinesPromise = this.journal.getAllStateRecords();
		const conflicts = await this.journal.getAllConflicts();
		const hiddenPatterns = new Set(this.settings.includeHiddenPaths);
		for (const conflict of conflicts) {
			for (const path of [conflict.path, conflict.remoteArtifactPath]) {
				const root = path ? pathSegments(path)[0] : undefined;
				if (root?.startsWith('.')) hiddenPatterns.add(`${root}/**`);
			}
		}
		const [hiddenFiles, remoteObjects, baselines] = await Promise.all([
			this.vault.getHiddenFiles([...hiddenPatterns]),
			remoteObjectsPromise,
			baselinesPromise,
		]);

		for (const conflict of conflicts) {
			const canonical = normalizePath(conflict.path);
			this.getOrCreate(contexts, canonical).conflict = conflict;
			if (conflict.remoteArtifactPath) {
				conflictArtifacts.set(normalizePath(conflict.remoteArtifactPath), canonical);
			}
		}

		for (const file of [...this.vault.getFiles(), ...hiddenFiles]) {
			const canonical = normalizePath(file.path);
			this.occupiedPaths.add(occupancyKey(canonical));
			const conflictPath = conflictArtifacts.get(canonical);
			if (conflictPath) {
				this.getOrCreate(contexts, conflictPath).hasConflictArtifacts = true;
				continue;
			}

			if (this.shouldExclude(canonical)) continue;

			const ctx = this.getOrCreate(contexts, canonical);
			if (ctx.local && ctx.local.file.path !== file.path) {
				throw new Error(
					`Unicode path collision: "${ctx.local.file.path}" and "${file.path}" normalize to the same path "${canonical}". Rename one before syncing.`,
				);
			}
			ctx.local = { file, mtime: file.stat.mtime, size: file.stat.size };
		}

		for (const obj of remoteObjects) {
			const canonical = remoteToLocal(obj.key, normalizedPrefix);
			if (!canonical || this.shouldExclude(canonical)) continue;

			const relativeKey = normalizedPrefix
				? obj.key.slice(normalizedPrefix.length)
				: obj.key;
			const ctx = this.getOrCreate(contexts, canonical);
			// If both NFC and NFD keys somehow exist remotely, prefer the canonical NFC key.
			if (!ctx.remote || relativeKey === canonical) {
				ctx.remote = {
					relativeKey,
					objectInfo: { ...obj, etag: normalizeEntityTag(obj.etag) },
				};
			}
		}

		for (const baseline of baselines) {
			const canonical = normalizePath(baseline.path);
			if (this.shouldExclude(canonical)) continue;
			this.getOrCreate(contexts, canonical).baseline = baseline;
		}

		for (const path of contexts.keys()) {
			this.occupiedPaths.add(occupancyKey(path));
		}
		for (const conflict of conflicts) {
			// An interrupted copy is rewritten at its recorded path, so keep that reserved.
			if (conflict.remoteArtifactPath && conflict.artifactWritten === false) {
				this.occupiedPaths.add(occupancyKey(normalizePath(conflict.remoteArtifactPath)));
			}
		}

		return contexts;
	}

	private async classifyLocal(ctx: PathContext): Promise<LocalClassification> {
		if (!ctx.local) return 'L0';
		if (!ctx.baseline) return 'L+';

		if (ctx.local.size !== ctx.baseline.localSize) return 'LΔ';
		if (ctx.local.mtime === ctx.baseline.localMtime) return 'L=';

		const fp = await this.computeLocalFingerprint(ctx);
		return fp === ctx.baseline.contentFingerprint ? 'L=' : 'LΔ';
	}

	private async classifyRemote(ctx: PathContext): Promise<RemoteClassification> {
		if (!ctx.remote) return 'R0';
		if (!ctx.baseline) return 'R+';

		const remoteEtag = ctx.remote.objectInfo.etag;
		if (remoteEtag && ctx.baseline.remoteEtag && remoteEtag === ctx.baseline.remoteEtag) {
			return 'R=';
		}

		// A resolved conflict leaves a baseline of unknown size (-1).
		const { localSize } = ctx.baseline;
		if (localSize >= 0 && ctx.remote.objectInfo.size !== localSize) return 'RΔ';

		await this.ensureRemoteFingerprint(ctx);
		return ctx.remoteFingerprint === ctx.baseline.contentFingerprint ? 'R=' : 'RΔ';
	}

	private async computeLocalFingerprint(ctx: PathContext): Promise<string> {
		if (ctx.localFingerprint) return ctx.localFingerprint;

		const file = ctx.local?.file;
		if (!file) throw new Error(`No local file for ${ctx.path}`);

		const content = await readVaultFile(this.vault, file);
		ctx.localFingerprint = await fingerprint(content);
		return ctx.localFingerprint;
	}

	private async ensureRemoteFingerprint(ctx: PathContext): Promise<void> {
		if (ctx.remoteFingerprint) return;
		if (!ctx.remote) return;

		const key = ctx.remote.relativeKey;
		if (!ctx.remote.head) {
			ctx.remote.head = (await this.s3Provider.headObject(key)) ?? undefined;
		}

		if (ctx.remote.head?.fingerprint) {
			ctx.remoteFingerprint = ctx.remote.head.fingerprint;
			return;
		}

		// The bytes are not kept: holding every compared object until execution
		// could exhaust memory on mobile.
		const downloaded = await this.s3Provider.downloadFileWithMetadata(key);
		if (!downloaded) return;
		ctx.remoteFingerprint = await fingerprint(downloaded.content);
	}

	private sortPlan(plan: SyncPlanItem[]): SyncPlanItem[] {
		const order: Record<SyncAction, number> = {
			'adopt': 0,
			'forget': 1,
			'rename-remote': 2,
			'delete-local': 3,
			'delete-remote': 4,
			'download': 5,
			'upload': 6,
			'conflict': 7,
			'skip': 8,
		};

		return plan.sort((a, b) => {
			return order[a.action] - order[b.action] || a.path.localeCompare(b.path);
		});
	}

	private getOrCreate(map: Map<string, PathContext>, path: string): PathContext {
		const existing = map.get(path);
		if (existing) return existing;

		const created: PathContext = { path, hasConflictArtifacts: false };
		map.set(path, created);
		return created;
	}

	private attachLocalPreconditions(item: SyncPlanItem, ctx: PathContext): void {
		if (!this.needsLocalPrecondition(item)) return;

		if (ctx.local) {
			item.expectedLocalMtime = ctx.local.mtime;
			item.expectedLocalSize = ctx.local.size;
		} else {
			item.expectLocalAbsent = true;
		}
	}

	private remoteChangedSinceConflict(ctx: PathContext): boolean {
		const recorded = ctx.conflict?.remoteEtag;
		const current = ctx.remote?.objectInfo.etag;
		return !!recorded && !!current && current !== recorded;
	}

	/** Reserve `REMOTE_<file>`, or `REMOTE_<n>_<file>` when that name is taken. */
	private claimArtifactPath(path: string): string {
		const segments = pathSegments(path);
		const fileName = segments.pop();
		for (let n = 1; ; n++) {
			const prefix = n === 1 ? 'REMOTE_' : `REMOTE_${n}_`;
			const candidate = [...segments, `${prefix}${fileName}`].join('/');
			const key = occupancyKey(candidate);
			if (this.occupiedPaths.has(key)) continue;
			this.occupiedPaths.add(key);
			return candidate;
		}
	}

	private needsLocalPrecondition(item: SyncPlanItem): boolean {
		return item.action === 'adopt'
			|| item.action === 'upload'
			|| item.action === 'download'
			|| item.action === 'delete-local'
			|| item.action === 'rename-remote'
			|| item.action === 'conflict';
	}

	private shouldExclude(path: string): boolean {
		return !isInSyncScope(path, this.vault.configDir, this.settings);
	}
}
