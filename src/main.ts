import { Notice, Platform, Plugin, requestUrl, TAbstractFile } from 'obsidian';
import {
	cloneSettings,
	ConflictRecord,
	DEFAULT_SETTINGS,
	S3SyncSettings,
	SyncProgress,
	SyncResult,
} from './types';
import { S3SyncSettingTab } from './settings';
import { StatusBar } from './statusbar';
import { S3Provider } from './storage/S3Provider';
import { SyncJournal } from './sync/SyncJournal';
import { createObsidianVault } from './vault/ObsidianVault';
import { isNeverSyncable, validateHiddenPatterns } from './vault/hiddenPaths';
import { SyncEngine } from './sync/SyncEngine';
import { SyncScheduler, SyncTriggerSource } from './sync/SyncScheduler';
import { ConflictResolutionChoice, SyncConflictModal } from './sync/SyncConflictModal';
import { isHiddenPath, matchesAnyGlob, normalizePath } from './utils/paths';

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

	private s3Provider: S3Provider | null = null;
	private statusBar: StatusBar | null = null;
	private progressNotice: Notice | null = null;
	private conflictModal: SyncConflictModal | null = null;
	private lastConflicts: ConflictRecord[] = [];
	private syncJournal: SyncJournal | null = null;
	private syncEngine: SyncEngine | null = null;
	private syncScheduler: SyncScheduler | null = null;
	private vaultReady = false;
	private lastAutoNotice: string | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();

		const vault = createObsidianVault(this.app, this.manifest.id);
		this.s3Provider = new S3Provider(this.settings, { requestFn: requestUrl });
		this.conflictModal = new SyncConflictModal(
			this.app,
			() => {
				void this.triggerManualSync();
			},
			(path, choice) => this.resolveConflict(path, choice),
			(choice) => {
				void this.resolveAllConflicts(choice);
			},
		);

		const openConflictsOrSync = (): void => {
			if (this.lastConflicts.length > 0) {
				this.conflictModal?.openFor(this.lastConflicts);
				return;
			}
			void this.triggerManualSync();
		};

		if (!Platform.isMobile) {
			this.statusBar = new StatusBar(this, openConflictsOrSync);
			this.statusBar.init();
		}

		this.syncJournal = new SyncJournal(vault);
		await this.syncJournal.initialize();
		const corruptionError = this.syncJournal.getCorruptionError();
		if (corruptionError) {
			new Notice(`S3 Sync: ${corruptionError}`, 15_000);
		} else {
			this.lastConflicts = await this.syncJournal.getAllConflicts();
		}

		this.syncEngine = new SyncEngine(
			vault,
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

		// On mobile there is no status bar, so tapping the ribbon icon opens
		// unresolved conflicts when any exist, matching desktop status bar behavior.
		this.addRibbonIcon('refresh-cw', 'Sync vault', () => {
			openConflictsOrSync();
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
					this.lastConflicts = await this.syncJournal.getAllConflicts();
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

		// Never register vault/DOM auto-sync triggers or start timers before Obsidian
		// finishes indexing the vault; syncing a half-loaded vault would treat
		// unloaded notes as locally deleted.
		this.app.workspace.onLayoutReady(() => {
			this.vaultReady = true;
			this.registerAutoSyncTriggers();
			this.startSyncServices();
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

	private registerAutoSyncTriggers(): void {
		const onVaultEvent = (file: TAbstractFile): void => {
			if (this.syncEngine?.isInProgress()) return;
			if (!this.isPathInSyncScope(file.path)) return;
			this.syncScheduler?.notifyLocalChange();
		};

		this.registerEvent(this.app.vault.on('create', onVaultEvent));
		this.registerEvent(this.app.vault.on('modify', onVaultEvent));
		this.registerEvent(this.app.vault.on('delete', onVaultEvent));
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
			if (this.syncEngine?.isInProgress()) return;
			if (this.isPathInSyncScope(file.path) || this.isPathInSyncScope(oldPath)) {
				this.syncScheduler?.notifyLocalChange();
			}
		}));

		this.registerDomEvent(activeDocument, 'visibilitychange', () => {
			if (activeDocument.visibilityState === 'visible') {
				this.syncScheduler?.notifyResume();
			}
		});
		this.registerDomEvent(activeWindow, 'focus', () => {
			this.syncScheduler?.notifyResume();
		});
	}

	private isPathInSyncScope(path: string): boolean {
		const canonical = normalizePath(path);
		if (isNeverSyncable(canonical, this.app.vault.configDir)) return false;
		if (isHiddenPath(canonical) && !matchesAnyGlob(canonical, this.settings.includeHiddenPaths)) {
			return false;
		}
		return !matchesAnyGlob(canonical, this.settings.excludePatterns);
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) as Partial<S3SyncSettings> | null) ?? {};

		const merged = { ...DEFAULT_SETTINGS, ...data };
		const hidden = toPatternList(merged.includeHiddenPaths);
		const excludes = toPatternList(merged.excludePatterns);
		merged.includeHiddenPaths = hidden.patterns;
		merged.excludePatterns = excludes.patterns;
		if (typeof merged.prefix !== 'string') merged.prefix = '';
		this.settings = cloneSettings(merged);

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

		if (rejected.length > 0 || dropped > 0) {
			await this.saveData(this.settings);
		}
	}

	async saveSettings(): Promise<void> {
		if (this.syncEngine?.isInProgress()) {
			await this.loadSettings();
			new Notice('Cannot change settings while a sync is in progress.');
			return;
		}

		this.s3Provider?.updateSettings(this.settings);
		this.syncEngine?.updateSettings(this.settings);
		this.syncScheduler?.updateSettings(this.settings);
		await this.saveData(this.settings);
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
		if (this.vaultReady && this.settings.syncEnabled && this.settings.autoSyncEnabled) {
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
		let message: string | null = null;
		let timeout = 8_000;
		if (nonRecoverable) {
			message = `S3 Sync: ${nonRecoverable.message}`;
			timeout = 15_000;
		} else if (result.errors[0]) {
			message = `S3 Sync error: ${result.errors[0].message}`;
		} else if (result.conflicts.length > 0) {
			message = `S3 Sync: ${result.conflicts.length} conflict(s). Run "Show conflicts" to review.`;
		}

		if (!message) {
			this.lastAutoNotice = null;
			return;
		}
		if (message === this.lastAutoNotice) {
			return;
		}
		this.lastAutoNotice = message;
		new Notice(message, timeout);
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

	async resolveConflict(path: string, choice: ConflictResolutionChoice): Promise<void> {
		if (!this.syncEngine) {
			new Notice('Sync engine is not initialized yet.');
			return;
		}

		try {
			await this.syncEngine.resolveConflict(path, choice);
			this.lastConflicts = this.syncJournal
				? await this.syncJournal.getAllConflicts()
				: [];
			this.updateStatusBarFromSettings();
			new Notice(`Resolved ${path} keeping ${choice}.`);
		} catch (error) {
			new Notice(error instanceof Error ? error.message : 'Failed to resolve conflict.');
		}
	}

	async resolveAllConflicts(choice: ConflictResolutionChoice): Promise<void> {
		if (!this.syncEngine) {
			new Notice('Sync engine is not initialized yet.');
			return;
		}

		try {
			const count = await this.syncEngine.resolveAllConflicts(choice);
			this.lastConflicts = this.syncJournal
				? await this.syncJournal.getAllConflicts()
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
		if (!this.vaultReady) {
			new Notice('Vault is still loading. Try syncing again in a moment.');
			return;
		}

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
