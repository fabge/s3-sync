/** Thin sync-cycle orchestrator; planner/executor do the heavy lifting. */

import {
	cloneSettings,
	ConflictRecord,
	S3SyncSettings,
	SyncOptions,
	SyncPlanItem,
	SyncProgressCallback,
	SyncResult,
	VaultLike,
} from '../types';
import { isVaultFile } from '../vault/entries';
import { normalizePrefix } from '../utils/paths';
import { S3Provider } from '../storage/S3Provider';
import { DESTINATION_FINGERPRINT_KEY, SyncJournal } from './SyncJournal';
import { SyncPlanner } from './SyncPlanner';
import { SyncExecutor } from './SyncExecutor';

const LAST_SUCCESSFUL_SYNC_KEY = 'lastSuccessfulSyncAt';
/** Below this many changes a percentage says little: two edits in a three-note vault are 67%. */
const MIN_CHANGES_FOR_LIMIT = 5;

async function withJournalContext<T>(phase: string, operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed ${phase}: ${cause}`);
	}
}

export class SyncEngine {
	private isSyncing = false;
	private settings: S3SyncSettings;

	constructor(
		private vault: VaultLike,
		private s3Provider: S3Provider,
		private journal: SyncJournal,
		settings: S3SyncSettings,
	) {
		this.settings = cloneSettings(settings);
	}

	updateSettings(settings: S3SyncSettings): void {
		if (this.isSyncing) {
			throw new Error('Cannot update sync settings while a sync is in progress.');
		}
		this.settings = cloneSettings(settings);
	}

	isInProgress(): boolean {
		return this.isSyncing;
	}

	async sync(onProgress?: SyncProgressCallback, options: SyncOptions = {}): Promise<SyncResult> {
		if (this.isSyncing) {
			throw new Error('Sync already in progress');
		}

		this.isSyncing = true;
		try {
			const startFingerprint = this.destinationFingerprint();
			const storedDestinationFingerprint = await this.getStoredDestinationFingerprint();
			const destinationGuardResult = this.checkDestinationFingerprint(
				storedDestinationFingerprint,
				startFingerprint,
			);
			if (destinationGuardResult) {
				return destinationGuardResult;
			}

			const planner = new SyncPlanner(
				this.vault,
				this.s3Provider,
				this.journal,
				this.settings,
			);
			const { items: plan, syncedFileCount, changedSyncedFileCount } = await planner.buildPlan(onProgress);
			if (storedDestinationFingerprint === undefined) {
				await withJournalContext(
					'recording destination fingerprint',
					() => this.journal.setMetadata(DESTINATION_FINGERPRINT_KEY, startFingerprint),
				);
			}
			const destructivePlanError = await this.checkDestructivePlan(plan);
			if (destructivePlanError) {
				return this.buildBlockedResult(destructivePlanError, 'delete-local');
			}
			const protectError = options.ignoreChangeLimit
				? null
				: this.checkProtectModifyThreshold(syncedFileCount, changedSyncedFileCount);
			if (protectError) {
				return { ...this.buildBlockedResult(protectError), exceededChangeLimit: true };
			}

			const executor = new SyncExecutor(
				this.vault,
				this.s3Provider,
				this.journal,
			);
			const result = await executor.execute(plan, onProgress);

			const completedAnyWork =
				result.errors.length === 0
				|| result.filesUploaded > 0
				|| result.filesDownloaded > 0
				|| result.filesDeleted > 0;
			if (completedAnyWork) {
				await this.journal.setMetadata(LAST_SUCCESSFUL_SYNC_KEY, Date.now());
			}

			return result;
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error';
			console.error(`[S3 Sync] Sync failed: ${message}`);

			return {
				completedAt: Date.now(),
				filesUploaded: 0,
				filesDownloaded: 0,
				filesDeleted: 0,
				conflicts: [],
				errors: [{ path: '', action: 'skip', message, recoverable: false }],
			};
		} finally {
			this.isSyncing = false;
		}
	}

	async resetJournalForCurrentDestination(): Promise<void> {
		if (this.isSyncing) {
			throw new Error('Cannot reset the sync journal while a sync is in progress.');
		}

		this.isSyncing = true;
		try {
			const fingerprint = this.destinationFingerprint();
			await withJournalContext(
				'resetting sync journal for the current destination',
				() => this.journal.resetForDestination(fingerprint),
			);
		} finally {
			this.isSyncing = false;
		}
	}

	async resolveConflict(path: string, choice: 'remote' | 'local'): Promise<boolean> {
		if (this.isSyncing) {
			throw new Error('Cannot resolve conflicts while a sync is in progress.');
		}

		this.isSyncing = true;
		try {
			const conflict = await this.journal.getConflict(path);
			if (!conflict) return false;
			await this.applyConflictResolution(conflict, choice);
			return true;
		} finally {
			this.isSyncing = false;
		}
	}

	async resolveAllConflicts(choice: 'remote' | 'local'): Promise<number> {
		if (this.isSyncing) {
			throw new Error('Cannot resolve conflicts while a sync is in progress.');
		}

		this.isSyncing = true;
		try {
			const conflicts = await this.journal.getAllConflicts();
			await this.journal.withBatch(async () => {
				for (const conflict of conflicts) {
					await this.applyConflictResolution(conflict, choice);
				}
			});
			return conflicts.length;
		} finally {
			this.isSyncing = false;
		}
	}

	/**
	 * Handle all 6 (mode x choice) combinations explicitly:
	 *
	 * - `both` + `local`: trash REMOTE_ copy, keep local file, set baseline to current remote ETag
	 *   with empty fingerprint so next sync sees LΔ + R= and uploads conditionally.
	 * - `both` + `remote`: trash local file, rename REMOTE_ -> path, clear conflict so next sync adopts.
	 * - `local-only` + `local`: clear conflict & baseline so next sync sees L+ + R0 and uploads.
	 * - `local-only` + `remote`: trash local file, clear conflict & baseline (accepts remote delete).
	 * - `remote-only` + `local`: trash REMOTE_ copy, set baseline to current remote ETag/fingerprint
	 *   so next sync sees L0 + R= and conditionally deletes remote (re-conflicts if remote edited again!).
	 * - `remote-only` + `remote`: rename REMOTE_ -> path, clear conflict so next sync adopts.
	 */
	private async applyConflictResolution(
		conflict: ConflictRecord,
		choice: 'remote' | 'local',
	): Promise<void> {
		const remoteArtifact = conflict.remoteArtifactPath
			? await this.vault.getAbstractFileByPath(conflict.remoteArtifactPath)
			: null;
		const localFile = await this.vault.getAbstractFileByPath(conflict.path);

		if (choice === 'local') {
			if (isVaultFile(remoteArtifact)) {
				await this.vault.trashFile(remoteArtifact);
			}

			if (conflict.mode === 'both') {
				await this.journal.setStateRecord({
					path: conflict.path,
					contentFingerprint: '',
					localMtime: 0,
					localSize: -1,
					remoteEtag: conflict.remoteEtag,
				});
			} else if (conflict.mode === 'local-only') {
				await this.journal.deleteStateRecord(conflict.path);
			} else if (conflict.mode === 'remote-only') {
				await this.journal.setStateRecord({
					path: conflict.path,
					contentFingerprint: conflict.remoteFingerprint ?? '',
					localMtime: 0,
					localSize: -1,
					remoteEtag: conflict.remoteEtag,
				});
			}

			await this.journal.deleteConflict(conflict.path);
			return;
		}

		// choice === 'remote'
		if (conflict.mode === 'local-only') {
			if (isVaultFile(localFile)) {
				await this.vault.trashFile(localFile);
			}
			await this.journal.deleteStateRecord(conflict.path);
			await this.journal.deleteConflict(conflict.path);
			return;
		}

		// `both` or `remote-only` keeping remote
		if (isVaultFile(remoteArtifact)) {
			if (isVaultFile(localFile)) {
				await this.vault.trashFile(localFile);
			}
			await this.vault.rename(remoteArtifact, conflict.path);
		}
		await this.journal.deleteConflict(conflict.path);
	}

	private checkProtectModifyThreshold(
		syncedFileCount: number,
		changedSyncedFileCount: number,
	): string | null {
		const threshold = this.settings.protectModifyPercentage;
		if (threshold >= 100 || changedSyncedFileCount < MIN_CHANGES_FOR_LIMIT) {
			return null;
		}

		const changedPercentage = (changedSyncedFileCount / syncedFileCount) * 100;
		if (changedPercentage <= threshold) {
			return null;
		}

		return `Sync paused: ${changedSyncedFileCount} of ${syncedFileCount} synced files would change (${changedPercentage.toFixed(1)}%), exceeding the ${threshold}% protection threshold.`;
	}

	private async getStoredDestinationFingerprint(): Promise<string | number | boolean | undefined> {
		return await withJournalContext(
			'reading stored destination fingerprint',
			() => this.journal.getMetadata(DESTINATION_FINGERPRINT_KEY),
		);
	}

	private checkDestinationFingerprint(
		stored: string | number | boolean | undefined,
		current: string,
	): SyncResult | null {
		if (stored === undefined || stored === current) {
			return null;
		}

		return this.buildBlockedResult(
			'Destination changed since this journal was created. Review the bucket, region, and prefix, then use "Reset sync journal" in Advanced settings before syncing this destination.',
		);
	}

	private async checkDestructivePlan(plan: SyncPlanItem[]): Promise<string | null> {
		const deleteLocalCount = plan.filter((item) => item.action === 'delete-local').length;
		if (deleteLocalCount === 0) {
			return null;
		}

		const hasPriorSuccess = (await withJournalContext(
			'reading the last successful sync timestamp',
			() => this.journal.getMetadata(LAST_SUCCESSFUL_SYNC_KEY),
		)) !== undefined;

		if (hasPriorSuccess) {
			return null;
		}

		return `Aborted: destructive plan blocked. ${deleteLocalCount} local file(s) would be deleted for a destination with no recorded successful sync history. Verify the bucket and region, then reset the sync journal if you intentionally want to start fresh.`;
	}

	private buildBlockedResult(
		message: string,
		action: SyncPlanItem['action'] = 'skip',
	): SyncResult {
		const now = Date.now();
		console.error(`[S3 Sync] ${message}`);
		return {
			completedAt: now,
			filesUploaded: 0,
			filesDownloaded: 0,
			filesDeleted: 0,
			conflicts: [],
			errors: [{ path: '', action, message, recoverable: false }],
		};
	}

	private destinationFingerprint(): string {
		return JSON.stringify({
			bucket: this.settings.bucket,
			region: this.settings.region,
			prefix: normalizePrefix(this.settings.prefix),
		});
	}
}
