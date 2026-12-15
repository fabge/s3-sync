/**
 * IndexedDB persistence for per-file sync baselines, conflict records, and
 * plugin metadata. Reopens transparently if iOS WebKit terminates the backing
 * storage process after backgrounding, and bounds operations with a timeout so
 * a stalled IDB connection cannot hang sync indefinitely.
 */

import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { ConflictRecord, SyncStateRecord } from '../types';

type SyncJournalMetadataValue = string | number | boolean;

const DESTINATION_FINGERPRINT_KEY = 'destinationFingerprint';
const DB_NAME_PREFIX = 'obsidian-s3-sync-journal';
const DB_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 15_000;

interface SyncJournalDB extends DBSchema {
	stateRecords: { key: string; value: SyncStateRecord };
	conflicts: { key: string; value: ConflictRecord };
	metadata: { key: string; value: SyncJournalMetadataValue };
}

function isClosedConnectionError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.name === 'InvalidStateError'
		|| /closing|closed|terminated/i.test(error.message);
}

export class SyncJournal {
	private db: IDBPDatabase<SyncJournalDB> | null = null;
	private opening: Promise<IDBPDatabase<SyncJournalDB>> | null = null;
	private initialized = false;

	constructor(
		private journalId: string,
		private timeoutMs: number = DEFAULT_TIMEOUT_MS,
	) {}

	async initialize(): Promise<void> {
		this.initialized = true;
		await this.open();
	}

	private async open(): Promise<IDBPDatabase<SyncJournalDB>> {
		if (this.db) return this.db;
		if (this.opening) return this.opening;

		this.opening = this.withTimeout(
			openDB<SyncJournalDB>(`${DB_NAME_PREFIX}-${this.journalId}`, DB_VERSION, {
				upgrade(db) {
					db.createObjectStore('stateRecords', { keyPath: 'path' });
					db.createObjectStore('conflicts', { keyPath: 'path' });
					db.createObjectStore('metadata');
				},
				terminated: () => {
					this.db = null;
				},
			}),
			'opening sync journal',
		).then((db) => {
			this.opening = null;
			if (!this.initialized) {
				db.close();
				throw new Error('SyncJournal was closed while opening.');
			}
			this.db = db;
			return db;
		}, (error) => {
			this.opening = null;
			throw error;
		});

		return this.opening;
	}

	private async withDb<T>(label: string, operation: (db: IDBPDatabase<SyncJournalDB>) => Promise<T>): Promise<T> {
		if (!this.initialized) {
			throw new Error('SyncJournal not initialized. Call initialize() first.');
		}

		for (let attempt = 0; attempt < 2; attempt++) {
			const db = await this.open();
			try {
				return await this.withTimeout(operation(db), label);
			} catch (error) {
				if (attempt === 0 && isClosedConnectionError(error)) {
					this.db = null;
					continue;
				}
				throw error;
			}
		}

		throw new Error(`SyncJournal failed during ${label}`);
	}

	private async withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
		let timeoutId: number | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timeoutId = window.setTimeout(() => {
				this.db = null;
				reject(new Error(`IndexedDB timed out while ${label}`));
			}, this.timeoutMs);
		});

		try {
			return await Promise.race([promise, timeout]);
		} finally {
			if (timeoutId !== undefined) {
				window.clearTimeout(timeoutId);
			}
		}
	}

	async setStateRecord(record: SyncStateRecord): Promise<void> {
		await this.withDb('saving state record', (db) => db.put('stateRecords', record));
	}

	async deleteStateRecord(path: string): Promise<void> {
		await this.withDb('deleting state record', (db) => db.delete('stateRecords', path));
	}

	async getAllStateRecords(): Promise<SyncStateRecord[]> {
		return await this.withDb('reading state records', (db) => db.getAll('stateRecords'));
	}

	async setConflict(record: ConflictRecord): Promise<void> {
		await this.withDb('saving conflict record', (db) => db.put('conflicts', record));
	}

	async deleteConflict(path: string): Promise<void> {
		await this.withDb('deleting conflict record', (db) => db.delete('conflicts', path));
	}

	async getAllConflicts(): Promise<ConflictRecord[]> {
		return await this.withDb('reading conflict records', (db) => db.getAll('conflicts'));
	}

	async getMetadata(key: string): Promise<SyncJournalMetadataValue | undefined> {
		return await this.withDb('reading journal metadata', (db) => db.get('metadata', key));
	}

	async setMetadata(key: string, value: SyncJournalMetadataValue): Promise<void> {
		await this.withDb('saving journal metadata', (db) => db.put('metadata', value, key));
	}

	/** Atomically wipe all stores and re-stamp the destination fingerprint (journal reset). */
	async resetForDestination(destinationFingerprint: string): Promise<void> {
		await this.withDb('resetting sync journal', async (db) => {
			const tx = db.transaction(['stateRecords', 'conflicts', 'metadata'], 'readwrite');
			await Promise.all([
				tx.objectStore('stateRecords').clear(),
				tx.objectStore('conflicts').clear(),
				tx.objectStore('metadata').clear(),
				tx.objectStore('metadata').put(destinationFingerprint, DESTINATION_FINGERPRINT_KEY),
			]);
			await tx.done;
		});
	}

	close(): void {
		this.initialized = false;
		this.opening = null;
		if (this.db) {
			this.db.close();
			this.db = null;
		}
	}
}
