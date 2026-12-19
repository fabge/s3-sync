/**
 * Local JSON file persistence for per-file sync baselines, conflict records,
 * and plugin metadata. Stored inside the plugin's own config directory (never
 * synced, never evicted by iOS WebKit like IndexedDB).
 */

import { ConflictRecord, SyncStateRecord, VaultLike } from '../types';

export type SyncJournalMetadataValue = string | number | boolean;

const DESTINATION_FINGERPRINT_KEY = 'destinationFingerprint';
const JOURNAL_FILENAME = 'journal.json';
const JOURNAL_TMP_FILENAME = `${JOURNAL_FILENAME}.tmp`;
const JOURNAL_VERSION = 1;
const BATCH_FLUSH_EVERY = 50;

interface JournalFile {
	version: number;
	records: Record<string, SyncStateRecord>;
	conflicts: Record<string, ConflictRecord>;
	metadata: Record<string, SyncJournalMetadataValue>;
}

function emptyJournal(): JournalFile {
	return {
		version: JOURNAL_VERSION,
		records: {},
		conflicts: {},
		metadata: {},
	};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class SyncJournal {
	private data: JournalFile = emptyJournal();
	private initialized = false;
	private corruptionError: string | null = null;
	private batchDepth = 0;
	private dirtyCount = 0;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(private vault: VaultLike) {}

	async initialize(): Promise<void> {
		this.corruptionError = null;
		let raw = await this.vault.readPluginFile(JOURNAL_FILENAME);
		let recoveredFromTmp = false;
		if (raw === null) {
			const tmpRaw = await this.vault.readPluginFile(JOURNAL_TMP_FILENAME);
			if (tmpRaw !== null) {
				raw = tmpRaw;
				recoveredFromTmp = true;
			}
		}
		if (raw !== null) {
			try {
				if (raw.trim().length === 0) {
					throw new Error('journal.json is empty');
				}
				const parsed: unknown = JSON.parse(raw);
				if (
					!isPlainObject(parsed)
					|| parsed.version !== JOURNAL_VERSION
					|| !isPlainObject(parsed.records)
					|| !isPlainObject(parsed.conflicts)
					|| !isPlainObject(parsed.metadata)
				) {
					throw new Error('journal.json has an unexpected format');
				}
				this.data = {
					version: JOURNAL_VERSION,
					records: { ...(parsed.records as Record<string, SyncStateRecord>) },
					conflicts: { ...(parsed.conflicts as Record<string, ConflictRecord>) },
					metadata: { ...(parsed.metadata as Record<string, SyncJournalMetadataValue>) },
				};
				if (recoveredFromTmp) {
					await this.flush();
				}
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				this.data = emptyJournal();
				this.corruptionError =
					`Sync journal is damaged (${reason}). Use "Reset sync journal" in Advanced settings to recover.`;
				console.error(`[S3 Sync] ${this.corruptionError}`);
			}
		} else {
			this.data = emptyJournal();
		}
		this.initialized = true;
	}

	/** Non-null when journal.json existed but could not be parsed safely. */
	getCorruptionError(): string | null {
		return this.corruptionError;
	}

	private ensureReady(): void {
		if (!this.initialized) {
			throw new Error('SyncJournal not initialized. Call initialize() first.');
		}
		if (this.corruptionError) {
			throw new Error(this.corruptionError);
		}
	}

	/**
	 * Coalesce journal disk writes during a sync run, checkpointing every
	 * `BATCH_FLUSH_EVERY` mutations and flushing on exit.
	 */
	async withBatch<T>(operation: () => Promise<T>): Promise<T> {
		this.ensureReady();
		this.batchDepth++;
		try {
			return await operation();
		} finally {
			this.batchDepth--;
			if (this.batchDepth === 0 && this.dirtyCount > 0) {
				await this.flush();
			}
		}
	}

	async flush(): Promise<void> {
		this.dirtyCount = 0;
		const snapshot = JSON.stringify(this.data);
		const next = this.writeChain.then(() =>
			this.vault.writePluginFile(JOURNAL_FILENAME, snapshot),
		);
		this.writeChain = next.catch(() => {});
		await next;
	}

	private async markDirty(): Promise<void> {
		this.dirtyCount++;
		if (this.batchDepth === 0 || this.dirtyCount >= BATCH_FLUSH_EVERY) {
			await this.flush();
		}
	}

	async setStateRecord(record: SyncStateRecord): Promise<void> {
		this.ensureReady();
		this.data.records[record.path] = { ...record };
		await this.markDirty();
	}

	async deleteStateRecord(path: string): Promise<void> {
		this.ensureReady();
		if (!(path in this.data.records)) return;
		delete this.data.records[path];
		await this.markDirty();
	}

	async getStateRecord(path: string): Promise<SyncStateRecord | undefined> {
		this.ensureReady();
		const record = this.data.records[path];
		return record ? { ...record } : undefined;
	}

	async getAllStateRecords(): Promise<SyncStateRecord[]> {
		this.ensureReady();
		return Object.values(this.data.records).map((record) => ({ ...record }));
	}

	async setConflict(record: ConflictRecord): Promise<void> {
		this.ensureReady();
		this.data.conflicts[record.path] = { ...record };
		// Flush conflict records immediately (even inside a batch) so a REMOTE_
		// artifact can never exist on disk without a durable conflict record.
		await this.flush();
	}

	async deleteConflict(path: string): Promise<void> {
		this.ensureReady();
		if (!(path in this.data.conflicts)) return;
		delete this.data.conflicts[path];
		await this.markDirty();
	}

	async getConflict(path: string): Promise<ConflictRecord | undefined> {
		this.ensureReady();
		const record = this.data.conflicts[path];
		return record ? { ...record } : undefined;
	}

	async getAllConflicts(): Promise<ConflictRecord[]> {
		this.ensureReady();
		return Object.values(this.data.conflicts).map((record) => ({ ...record }));
	}

	async getMetadata(key: string): Promise<SyncJournalMetadataValue | undefined> {
		this.ensureReady();
		return this.data.metadata[key];
	}

	async setMetadata(key: string, value: SyncJournalMetadataValue): Promise<void> {
		this.ensureReady();
		this.data.metadata[key] = value;
		await this.markDirty();
	}

	/** Atomically wipe all state, clear any corruption flag, and stamp the destination fingerprint. */
	async resetForDestination(destinationFingerprint: string): Promise<void> {
		if (!this.initialized) {
			throw new Error('SyncJournal not initialized. Call initialize() first.');
		}
		this.corruptionError = null;
		this.data = {
			version: JOURNAL_VERSION,
			records: {},
			conflicts: {},
			metadata: { [DESTINATION_FINGERPRINT_KEY]: destinationFingerprint },
		};
		await this.flush();
	}

	close(): void {
		this.initialized = false;
	}
}
