import { Notice, Platform, Plugin } from 'obsidian';
import { cloneSettings, DEFAULT_SETTINGS, S3SyncSettings, SyncProgress, SyncResult } from './types';
import { S3SyncSettingTab } from './settings';
import { StatusBar } from './statusbar';
import { S3Provider } from './storage/S3Provider';
import { SyncJournal } from './sync/SyncJournal';
import { createObsidianVault } from './vault/ObsidianVault';
import { validateHiddenPatterns } from './vault/hiddenPaths';
import { SyncEngine } from './sync/SyncEngine';
import { SyncScheduler, SyncTriggerSource } from './sync/SyncScheduler';
import { ConflictResolutionChoice, SyncConflictModal } from './sync/SyncConflictModal';
import { generateUuid } from './utils/sha256';

interface PersistedPluginData extends Partial<S3SyncSettings> {
	journalId?: unknown;
}

interface ObsidianSettingsApi {
	open: () => void;
	openTabById: (id: string) => void;
}

/** data.json is user-editable, so a persisted glob list may be any shape. */
function toPatternList(value: unknown): { patterns: string[]; discarded: number } {
	if (!Array.isArray(value)) {
		return { patterns: [], discarded: value === undefined ? 0 : 1 };
	}
	const patterns = value.filter((entry): entry is string => typeof entry === 'string');
	return { patterns, discarded: value.length - patterns.length };
}

function formatProgressMessage(progress: SyncProgress): string {
	const verb = progress.phase === 'scanning' ? 'Scanning' : 'Syncing';
	return `${verb} ${progress.completed}/${progress.total}…`;
}

export default class S3SyncPlugin extends Plugin {
	settings!: S3SyncSettings;

	private journalId = '';
	private s3Provider: S3Provider | null = null;
	private statusBar: StatusBar | null = null;
	private progressNotice: Notice | null = null;
	private conflictModal: SyncConflictModal | null = null;
	private lastConflicts: string[] = [];
	private syncJournal: SyncJournal | null = null;
	private syncEngine: SyncEngine | null = null;
	private syncScheduler: SyncScheduler | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.s3Provider = new S3Provider(this.settings);
		this.conflictModal = new SyncConflictModal(
			this.app,
			() => {
				void this.triggerManualSync();
			},
			(choice) => {
				void this.resolveAllConflicts(choice);
			},
		);
		if (!Platform.isMobile) {
			this.statusBar = new StatusBar(this, () => {
				if (this.lastConflicts.length > 0) {
					this.conflictModal?.openFor(this.lastConflicts);
					return;
				}
				void this.triggerManualSync();
			});
			this.statusBar.init();
		}

		this.syncJournal = new SyncJournal(this.journalId);
		await this.syncJournal.initialize();
		this.lastConflicts = (await this.syncJournal.getAllConflicts()).map((c) => c.path);

		this.syncEngine = new SyncEngine(
			createObsidianVault(this.app),
			this.s3Provider,
			this.syncJournal,
			this.settings,
		);

		this.syncScheduler = new SyncScheduler(this.syncEngine, this.settings);
		this.syncScheduler.setCallbacks({
			onSyncStart: (source) => {
				this.statusBar?.updateSyncState({
					status: 'syncing',
					lastError: null,
					progress: null,
				});
				if (Platform.isMobile && source === 'manual') {
					this.dismissProgressNotice();
					this.progressNotice = new Notice('Scanning vault…', 0);
				}
			},
			onSyncProgress: (progress) => {
				this.statusBar?.updateSyncState({ progress });
				if (this.progressNotice) {
					this.progressNotice.setMessage(formatProgressMessage(progress));
				}
			},
			onSyncComplete: (result, source) => {
				this.dismissProgressNotice();
				const abortedBeforeExecution = result.errors.some((error) => !error.recoverable);
				if (!abortedBeforeExecution) {
					this.lastConflicts = result.conflicts;
				}
				const status = result.errors.length > 0
					? 'error'
					: this.lastConflicts.length > 0
						? 'conflicts'
						: 'synced';

				this.statusBar?.updateSyncState({
					status,
					lastSyncTime: result.completedAt,
					conflictCount: this.lastConflicts.length,
					lastError: result.errors[0]?.message ?? null,
					progress: null,
				});

				if (source === 'auto') {
					this.notifyAutoSyncOutcome(result);
				}
			},
		});

		this.updateStatusBarFromSettings();
		this.addSettingTab(new S3SyncSettingTab(this.app, this));

		this.addRibbonIcon('refresh-cw', 'Sync vault', async () => {
			await this.triggerManualSync();
		});
		this.addCommand({
			id: 'sync-now',
			name: 'Sync now',
			callback: async () => this.triggerManualSync(),
		});
		this.addCommand({
			id: 'show-conflicts',
			name: 'Show conflicts',
			callback: async () => {
				if (this.syncJournal) {
					this.lastConflicts = (await this.syncJournal.getAllConflicts()).map((c) => c.path);
				}
				if (this.lastConflicts.length === 0) {
					new Notice('No unresolved S3 sync conflicts.');
					return;
				}
				this.conflictModal?.openFor(this.lastConflicts);
			},
		});
		this.addCommand({
			id: 'open-settings',
			name: 'Open settings',
			callback: () => {
				const settings = (this.app as unknown as { setting: ObsidianSettingsApi }).setting;
				settings.open();
				settings.openTabById(this.manifest.id);
			},
		});
		this.startSyncServices();

		this.app.workspace.onLayoutReady(() => {
			if (this.settings.syncEnabled && this.settings.syncOnStartup) {
				void this.triggerSyncWithNotices('manual');
			}
		});
	}

	onunload(): void {
		this.stopSyncServices();
		this.dismissProgressNotice();

		this.syncJournal?.close();
		this.syncJournal = null;
		this.s3Provider?.destroy();
		this.s3Provider = null;
		this.statusBar?.destroy();
		this.statusBar = null;
		this.conflictModal?.close();
		this.conflictModal = null;
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) as PersistedPluginData | null) ?? {};
		const { journalId, ...settingsData } = data;
		const existingJournalId = typeof journalId === 'string' && journalId.length > 0
			? journalId
			: undefined;

		// data.json is hand-editable, so both glob lists are coerced to string
		// arrays before anything reads them. cloneSettings spreads them, so a
		// hand-edited `null` here would throw out of onload and leave no UI to
		// repair it from.
		const merged = { ...DEFAULT_SETTINGS, ...settingsData };
		const hidden = toPatternList(merged.includeHiddenPaths);
		const excludes = toPatternList(merged.excludePatterns);
		merged.includeHiddenPaths = hidden.patterns;
		merged.excludePatterns = excludes.patterns;
		this.settings = cloneSettings(merged);

		// Assigned before anything can persist: persistSettings() writes
		// journalId, so saving while it is still '' would orphan the journal
		// and silently discard every sync baseline on the next launch.
		this.journalId = existingJournalId ?? generateUuid();

		const { accepted, rejected } = validateHiddenPatterns(
			this.settings.includeHiddenPaths,
			this.app.vault.configDir,
		);
		this.settings.includeHiddenPaths = accepted;

		const dropped = hidden.discarded + excludes.discarded;
		for (const failure of rejected) {
			console.warn(`[S3 Sync] Dropped hidden path "${failure.pattern}": ${failure.reason}`);
		}
		if (dropped > 0) {
			console.warn(`[S3 Sync] Dropped ${dropped} non-string pattern(s) from data.json.`);
		}

		// Written back so an invalid entry is reported once, not on every load.
		if (!existingJournalId || rejected.length > 0 || dropped > 0) {
			await this.persistSettings();
		}
	}

	async saveSettings(): Promise<void> {
		if (this.syncEngine?.isInProgress()) {
			await this.loadSettings();
			new Notice('Cannot change settings while a sync is in progress.');
			return;
		}

		// No awaits between the in-progress check and these updates — an await
		// here would let a scheduled sync start against half-applied settings.
		this.s3Provider?.updateSettings(this.settings);
		this.syncEngine?.updateSettings(this.settings);
		this.syncScheduler?.updateSettings(this.settings);
		await this.persistSettings();
	}

	private async persistSettings(): Promise<void> {
		await this.saveData({
			...this.settings,
			journalId: this.journalId,
		});
	}

	onSettingsChanged(): void {
		this.updateStatusBarFromSettings();
		this.restartSyncServices();
	}

	private dismissProgressNotice(): void {
		this.progressNotice?.hide();
		this.progressNotice = null;
	}

	private updateStatusBarFromSettings(): void {
		if (!this.statusBar) {
			return;
		}

		if (!this.settings.syncEnabled) {
			this.statusBar.updateSyncState({
				status: 'disabled',
				lastSyncTime: null,
				conflictCount: 0,
				lastError: null,
				progress: null,
			});
			return;
		}

		this.statusBar.updateSyncState({
			status: this.lastConflicts.length > 0 ? 'conflicts' : 'idle',
			conflictCount: this.lastConflicts.length,
			lastError: null,
			progress: null,
		});
	}

	private startSyncServices(): void {
		if (this.settings.syncEnabled && this.settings.autoSyncEnabled) {
			this.syncScheduler?.start();
		}
	}

	private stopSyncServices(): void {
		this.syncScheduler?.stop();
	}

	private restartSyncServices(): void {
		this.stopSyncServices();
		this.startSyncServices();
	}

	private async triggerSyncWithNotices(source: SyncTriggerSource): Promise<void> {
		const result = await this.syncScheduler?.triggerSync(source);
		if (!result) {
			new Notice('Sync did not run.');
			return;
		}

		this.showSyncResultNotice(result);
	}

	private notifyAutoSyncOutcome(result: SyncResult): void {
		const nonRecoverable = result.errors.find((error) => !error.recoverable);
		if (nonRecoverable) {
			new Notice(`S3 Sync: ${nonRecoverable.message}`, 15_000);
			return;
		}
		if (result.errors[0]) {
			new Notice(`S3 Sync error: ${result.errors[0].message}`, 8_000);
			return;
		}
		if (result.conflicts.length > 0) {
			new Notice(`S3 Sync: ${result.conflicts.length} conflict(s). Run "Show conflicts" to review.`, 8_000);
		}
	}

	private showSyncResultNotice(result: SyncResult): void {
		const nonRecoverable = result.errors.find((error) => !error.recoverable);
		if (nonRecoverable) {
			new Notice(`S3 Sync failed: ${nonRecoverable.message}`, 15_000);
			return;
		}

		if (result.errors[0]) {
			new Notice(`Sync completed with errors: ${result.errors[0].message}`, 8_000);
			return;
		}

		if (result.conflicts.length > 0) {
			new Notice(`Sync completed with ${result.conflicts.length} conflict(s). Run "Show conflicts" to review.`, 8_000);
			return;
		}

		const filesSynced =
			result.filesUploaded
			+ result.filesDownloaded
			+ result.filesDeleted;

		if (filesSynced === 0) {
			new Notice('Sync completed: vault is up to date.');
			return;
		}

		new Notice(
			`Sync completed: ${filesSynced} file(s) changed — ${result.filesUploaded} uploaded, ${result.filesDownloaded} downloaded, ${result.filesDeleted} deleted`,
		);
	}

	async resolveAllConflicts(choice: ConflictResolutionChoice): Promise<void> {
		if (!this.syncEngine) {
			new Notice('Sync engine is not initialized yet.');
			return;
		}

		try {
			const count = await this.syncEngine.resolveAllConflicts(choice);
			this.lastConflicts = this.syncJournal
				? (await this.syncJournal.getAllConflicts()).map((c) => c.path)
				: [];
			this.updateStatusBarFromSettings();
			new Notice(`Resolved ${count} conflict(s) keeping ${choice}. Syncing…`);
			await this.triggerManualSync();
		} catch (error) {
			new Notice(error instanceof Error ? error.message : 'Failed to resolve conflicts.');
		}
	}

	async resetSyncJournal(): Promise<void> {
		if (!this.syncEngine) {
			throw new Error('Sync engine is not initialized yet.');
		}

		await this.syncEngine.resetJournalForCurrentDestination();
		this.lastConflicts = [];
		this.updateStatusBarFromSettings();
	}

	async triggerManualSync(): Promise<void> {
		if (!this.settings.syncEnabled) {
			new Notice('Sync is disabled. Enable it in settings.');
			return;
		}

		if (this.syncEngine?.isInProgress()) {
			new Notice('Sync already in progress…');
			return;
		}

		await this.triggerSyncWithNotices('manual');
	}

	getS3Provider(): S3Provider | null {
		return this.s3Provider;
	}
}
