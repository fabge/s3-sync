import { App, ButtonComponent, ConfirmationModal, Notice, PluginSettingTab, Setting, SettingDefinitionItem } from 'obsidian';
import type S3SyncPlugin from './main';
import { ConflictMode, ConflictResolutionChoice, ConnectionSettings, S3SyncSettings } from './types';
import { validateHiddenPatterns } from './vault/hiddenPaths';

const SYNC_INTERVAL_OPTIONS: Record<string, string> = {
	1: '1 minute',
	2: '2 minutes',
	5: '5 minutes',
	10: '10 minutes',
	15: '15 minutes',
	30: '30 minutes',
};

const CONFLICT_MODES: Record<ConflictMode, string> = {
	both: 'Both edited. The remote copy is saved beside your file as REMOTE_<name>.',
	'local-only': 'Edited locally, deleted remotely',
	'remote-only': 'Deleted locally, edited remotely. The remote copy is saved as REMOTE_<name>.',
};

const CONNECTION_KEYS = new Set(['region', 'bucket', 'prefix', 'accessKeyId', 'secretAccessKey']);
const KEYCHAIN_DESC = "Stored in Obsidian's Keychain on this device";

function isConnectionKey(key: string): key is keyof ConnectionSettings {
	return CONNECTION_KEYS.has(key);
}

function sameConnection(a: ConnectionSettings, b: ConnectionSettings): boolean {
	return (Object.keys(a) as (keyof ConnectionSettings)[]).every((key) => a[key] === b[key]);
}

function toLines(text: string): string[] {
	return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

export class S3SyncSettingTab extends PluginSettingTab {
	/** Connection edits stay here until saved, so sync never runs against a half-edited destination. */
	private draft: ConnectionSettings | null = null;
	private connectionActions: ButtonComponent[] = [];

	constructor(app: App, private plugin: S3SyncPlugin) {
		super(app, plugin);
	}

	hide(): void {
		this.draft = null;
		super.hide();
	}

	private get connection(): ConnectionSettings {
		return (this.draft ??= this.plugin.getConnection());
	}

	private refreshConnectionActions(): void {
		const dirty = !sameConnection(this.connection, this.plugin.getConnection());
		for (const button of this.connectionActions) button.setDisabled(!dirty);
	}

	getControlValue(key: string): unknown {
		if (isConnectionKey(key)) return this.connection[key];
		const settings = this.plugin.settings;
		if (key === 'syncIntervalMinutes') return String(settings.syncIntervalMinutes);
		if (key === 'excludePatterns' || key === 'includeHiddenPaths') return settings[key].join('\n');
		return settings[key as keyof S3SyncSettings];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (isConnectionKey(key)) {
			this.connection[key] = (value as string).trim();
			this.refreshConnectionActions();
			return;
		}
		const parsed = key === 'syncIntervalMinutes'
			? Number(value)
			: key === 'excludePatterns'
				? toLines(value as string)
				: key === 'includeHiddenPaths'
					? validateHiddenPatterns(toLines(value as string), this.app.vault.configDir).accepted
					: value;
		Object.assign(this.plugin.settings, { [key]: parsed });
		// A refused save restores the stored settings, so re-render to show them.
		if (!(await this.plugin.saveSettings())) this.update();
	}

	private confirmResolveAll(choice: ConflictResolutionChoice): void {
		new ConfirmationModal(this.app)
			.setTitle(`Keep all ${choice}?`)
			.setContent(choice === 'local'
				? 'Every conflicted file keeps its local version, and the next sync uploads it.'
				: 'Every conflicted file takes its remote version, including remote deletions.')
			.addButton((button) => button
				.setButtonText(`Keep all ${choice}`)
				.setDestructive()
				.onClick(() => this.plugin.resolveAllConflicts(choice)))
			.addCancelButton()
			.open();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const syncEnabled = (): boolean => this.plugin.settings.syncEnabled;
		const conflicts = this.plugin.getConflicts();

		return [
			{
				type: 'list',
				heading: 'Conflicts',
				visible: conflicts.length > 0,
				items: [
					...conflicts.map((conflict) => ({
						id: conflict.path,
						name: conflict.path,
						desc: CONFLICT_MODES[conflict.mode],
						render: (setting: Setting) => {
							setting
								.addButton((button) => button
									.setButtonText('Keep local')
									.onClick(() => this.plugin.resolveConflict(conflict.path, 'local')))
								.addButton((button) => button
									.setButtonText('Keep remote')
									.onClick(() => this.plugin.resolveConflict(conflict.path, 'remote')));
						},
					})),
					{
						name: 'Resolve all',
						desc: 'Your local files were left in place until you choose.',
						searchable: false,
						render: (setting: Setting) => {
							setting
								.addButton((button) => button
									.setButtonText('Keep all local')
									.onClick(() => this.confirmResolveAll('local')))
								.addButton((button) => button
									.setButtonText('Keep all remote')
									.onClick(() => this.confirmResolveAll('remote')));
						},
					},
				],
			},
			{
				type: 'group',
				heading: 'Connection',
				items: [
					{
						name: 'Region',
						desc: 'Region of the bucket, for example eu-central-1',
						control: { type: 'text', key: 'region', placeholder: 'eu-central-1' },
					},
					{
						name: 'Bucket',
						desc: 'Name of your S3 bucket',
						control: { type: 'text', key: 'bucket', placeholder: 'bucket-name' },
					},
					{
						name: 'Prefix',
						desc: 'Optional folder prefix inside the bucket (leave empty for bucket root)',
						control: { type: 'text', key: 'prefix', placeholder: 'notes/' },
					},
					{
						name: 'Access key ID',
						desc: KEYCHAIN_DESC,
						control: { type: 'text', key: 'accessKeyId' },
					},
					{
						name: 'Secret access key',
						desc: KEYCHAIN_DESC,
						render: (setting) => {
							setting.addText((text) => {
								text.inputEl.type = 'password';
								text.setValue(this.connection.secretAccessKey);
								text.onChange((value) => this.setControlValue('secretAccessKey', value));
							});
						},
					},
					{
						name: 'Test connection',
						desc: 'Verify bucket access with the connection shown above, saved or not',
						render: (setting) => {
							setting.addButton((button) => button
								.setButtonText('Test connection')
								.onClick(async () => {
									try {
										new Notice(await this.plugin.testConnection({ ...this.connection }));
									} catch (error) {
										new Notice(error instanceof Error ? error.message : 'Connection failed');
									}
								}));
						},
					},
					{
						name: 'Save connection',
						desc: 'Sync keeps using the saved connection until you save. Leaving settings discards unsaved changes.',
						render: (setting) => {
							this.connectionActions = [];
							setting
								.addButton((button) => {
									this.connectionActions.push(button);
									button.setButtonText('Discard').onClick(() => {
										this.draft = null;
										this.update();
									});
								})
								.addButton((button) => {
									this.connectionActions.push(button);
									button.setCta().setButtonText('Save connection').onClick(async () => {
										try {
											await this.plugin.saveConnection({ ...this.connection });
											this.refreshConnectionActions();
											new Notice('Connection saved.');
										} catch (error) {
											new Notice(error instanceof Error ? error.message : 'Could not save the connection.');
										}
									});
								});
							this.refreshConnectionActions();
						},
					},
				],
			},
			{
				type: 'group',
				heading: 'Sync',
				items: [
					{
						name: 'Enable sync',
						desc: 'Enable bi-directional vault synchronization',
						control: { type: 'toggle', key: 'syncEnabled' },
					},
					{
						name: 'Auto-sync',
						desc: 'Automatically sync after edits, when returning to Obsidian, and at regular intervals',
						visible: syncEnabled,
						control: { type: 'toggle', key: 'autoSyncEnabled' },
					},
					{
						name: 'Sync interval',
						desc: 'How often to automatically sync',
						visible: () => syncEnabled() && this.plugin.settings.autoSyncEnabled,
						control: { type: 'dropdown', key: 'syncIntervalMinutes', options: SYNC_INTERVAL_OPTIONS },
					},
					{
						name: 'Sync on startup',
						desc: 'Run one sync after the vault has finished loading',
						visible: syncEnabled,
						control: { type: 'toggle', key: 'syncOnStartup' },
					},
				],
			},
			{
				type: 'group',
				heading: 'Advanced',
				items: [
					{
						name: 'Abort if changed files exceed threshold',
						desc: 'Pauses sync when at least 5 already-synced files, and more than this percentage of them, would change. The first sync to a destination is exempt. Use 100 to disable the protection.',
						control: {
							type: 'number',
							key: 'protectModifyPercentage',
							min: 0,
							max: 100,
							validate: (value) => (value < 0 || value > 100 ? 'Enter a percentage from 0 to 100.' : undefined),
						},
					},
					{
						name: 'Exclude patterns',
						desc: 'One glob pattern per line',
						control: { type: 'textarea', key: 'excludePatterns', rows: 6, placeholder: '**/workspace*\n.trash/**' },
					},
					{
						name: 'Sync hidden folders',
						desc: 'One glob per line, each starting with a dot-prefixed folder (for example .claude/**). '
							+ 'Obsidian hides these from its vault index, so they sync as plain files and never '
							+ 'appear as notes. .git, .trash and the Obsidian config folder can never be added.',
						control: {
							type: 'textarea',
							key: 'includeHiddenPaths',
							rows: 4,
							placeholder: '.claude/**\n.codex/**',
							validate: (value) => validateHiddenPatterns(toLines(value), this.app.vault.configDir)
								.rejected.map(({ pattern, reason }) => `${pattern}: ${reason}`)
								.join('\n'),
						},
					},
					{
						name: 'Reset sync journal',
						desc: 'Clears remembered sync baselines for the current bucket and region. Use this after intentionally switching destinations.',
						render: (setting) => {
							setting.addButton((button) => button
								.setDestructive()
								.setButtonText('Reset sync journal')
								.onClick(async () => {
									try {
										await this.plugin.resetSyncJournal();
										new Notice('Sync journal reset for the current destination.');
									} catch (error) {
										new Notice(error instanceof Error ? error.message : 'Failed to reset sync journal');
									}
								}));
						},
					},
				],
			},
		];
	}
}
