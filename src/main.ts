import { ConfirmationModal, Notice, Platform, Plugin, requestUrl, TAbstractFile } from 'obsidian';
import {
	ConflictRecord,
	ConnectionSettings,
	S3Credentials,
	S3SyncSettings,
	SyncOptions,
	SyncProgress,
	SyncResult,
} from './types';
import { parsePersistedSettings } from './persistedSettings';
import { S3SyncSettingTab } from './settings';
import { StatusBar } from './statusbar';
import { S3Provider } from './storage/S3Provider';
import { SyncJournal } from './sync/SyncJournal';
import { createObsidianVault } from './vault/ObsidianVault';
import { isInSyncScope } from './vault/hiddenPaths';
import { SyncEngine } from './sync/SyncEngine';
import { SyncScheduler, SyncTriggerSource } from './sync/SyncScheduler';
import { ConflictResolutionChoice, SyncConflictModal } from './sync/SyncConflictModal';
import { normalizePath } from './utils/paths';

interface ObsidianSettingsApi {
	open: () => void;
	openTabById: (id: string) => void;
}

/** Keychain is per device and only this plugin uses these, so the IDs are fixed. */
const ACCESS_KEY_ID_SECRET = 's3-sync-access-key-id';
const SECRET_ACCESS_KEY_SECRET = 's3-sync-secret-access-key';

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
		this.s3Provider = new S3Provider(this.settings, {
			requestFn: requestUrl,
			credentials: () => this.readCredentials(),
		});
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
		this.s3Provider = null;
		this.statusBar?.destroy();
		this.statusBar = null;
		this.conflictModal?.close();
		this.conflictModal = null;
	}

	private registerAutoSyncTriggers(): void {
		const onVaultEvent = (file: TAbstractFile): void => {
			if (!this.isPathInSyncScope(file.path)) return;
			this.syncScheduler?.notifyLocalChange();
		};

		this.registerEvent(this.app.vault.on('create', onVaultEvent));
		this.registerEvent(this.app.vault.on('modify', onVaultEvent));
		this.registerEvent(this.app.vault.on('delete', onVaultEvent));
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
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
		return isInSyncScope(normalizePath(path), this.app.vault.configDir, this.settings);
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<S3SyncSettings> | null;
		const { settings, warnings } = parsePersistedSettings(data, this.app.vault.configDir);
		this.settings = settings;

		if (warnings.length > 0) {
			for (const warning of warnings) console.warn(`[S3 Sync] ${warning}`);
			await this.saveData(this.settings);
		}
	}

	/** Applies and persists `this.settings`; returns false when a running sync forces a revert. */
	async saveSettings(): Promise<boolean> {
		if (this.syncEngine?.isInProgress()) {
			await this.loadSettings();
			new Notice('Cannot change settings while a sync is in progress.');
			return false;
		}

		this.s3Provider?.updateSettings(this.settings);
		this.syncEngine?.updateSettings(this.settings);
		this.syncScheduler?.updateSettings(this.settings);
		await this.saveData(this.settings);
		this.updateStatusBarFromSettings();
		this.restartSyncServices();
		return true;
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

	private async triggerSyncWithNotices(source: SyncTriggerSource, options?: SyncOptions): Promise<void> {
		const result = await this.syncScheduler?.triggerSync(source, options);
		if (!result) {
			new Notice('Sync did not run.');
			return;
		}

		if (result.exceededChangeLimit) {
			new ConfirmationModal(this.app)
				.setTitle('Sync paused')
				.setContent(result.errors[0]?.message ?? '')
				.addButton((button) => button
					.setButtonText('Sync anyway')
					.setDestructive()
					.onClick(() => {
						void this.triggerSyncWithNotices(source, { ignoreChangeLimit: true });
					}))
				.addCancelButton()
				.open();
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
			if (result.exceededChangeLimit) message += ' Run "Sync now" to review.';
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

	/** Resolves one conflict and returns those that remain. */
	async resolveConflict(path: string, choice: ConflictResolutionChoice): Promise<ConflictRecord[]> {
		if (!this.syncEngine) {
			new Notice('Sync engine is not initialized yet.');
			return this.lastConflicts;
		}

		try {
			const resolved = await this.syncEngine.resolveConflict(path, choice);
			this.lastConflicts = this.syncJournal
				? await this.syncJournal.getAllConflicts()
				: [];
			this.updateStatusBarFromSettings();
			new Notice(resolved ? `Resolved ${path} keeping ${choice}.` : `${path} is no longer in conflict.`);
		} catch (error) {
			new Notice(error instanceof Error ? error.message : 'Failed to resolve conflict.');
		}
		return this.lastConflicts;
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

	async saveConnection(connection: ConnectionSettings): Promise<void> {
		if (this.syncEngine?.isInProgress()) {
			throw new Error('Wait for the current sync to finish before saving the connection.');
		}
		const { accessKeyId, secretAccessKey, ...destination } = connection;
		this.app.secretStorage.setSecret(ACCESS_KEY_ID_SECRET, accessKeyId);
		this.app.secretStorage.setSecret(SECRET_ACCESS_KEY_SECRET, secretAccessKey);
		Object.assign(this.settings, destination);
		await this.saveSettings();
	}

	getConnection(): ConnectionSettings {
		const { region, bucket, prefix } = this.settings;
		return { region, bucket, prefix, ...this.readCredentials() };
	}

	/** Tests a connection without applying it, so unsaved edits never reach the sync engine. */
	async testConnection(connection: ConnectionSettings): Promise<string> {
		const { accessKeyId, secretAccessKey } = connection;
		const provider = new S3Provider({ ...this.settings, ...connection }, {
			requestFn: requestUrl,
			credentials: () => ({ accessKeyId, secretAccessKey }),
		});
		return await provider.testConnection();
	}

	private readCredentials(): S3Credentials {
		return {
			accessKeyId: this.app.secretStorage.getSecret(ACCESS_KEY_ID_SECRET) ?? '',
			secretAccessKey: this.app.secretStorage.getSecret(SECRET_ACCESS_KEY_SECRET) ?? '',
		};
	}
}
