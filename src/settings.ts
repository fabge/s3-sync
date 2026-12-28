import {
	App,
	ButtonComponent,
	Notice,
	PluginSettingTab,
	SecretComponent,
	Setting,
	TextAreaComponent,
	TextComponent,
} from 'obsidian';
import type S3SyncPlugin from './main';
import { ConnectionSettings, S3SyncSettings, SyncIntervalMinutes } from './types';
import { validateHiddenPatterns } from './vault/hiddenPaths';

const SYNC_INTERVAL_NAMES: Record<SyncIntervalMinutes, string> = {
	1: '1 minute',
	2: '2 minutes',
	5: '5 minutes',
	10: '10 minutes',
	15: '15 minutes',
	30: '30 minutes',
};

function connectionOf(settings: S3SyncSettings): ConnectionSettings {
	return {
		region: settings.region,
		bucket: settings.bucket,
		prefix: settings.prefix,
		accessKeyIdSecret: settings.accessKeyIdSecret,
		secretAccessKeySecret: settings.secretAccessKeySecret,
	};
}

function sameConnection(a: ConnectionSettings, b: ConnectionSettings): boolean {
	return (Object.keys(a) as (keyof ConnectionSettings)[]).every((key) => a[key] === b[key]);
}

export class S3SyncSettingTab extends PluginSettingTab {
	private pendingFlushers: (() => Promise<void>)[] = [];
	/** Connection edits stay here until saved, so sync never runs against a half-edited destination. */
	private connectionDraft: ConnectionSettings | null = null;

	constructor(app: App, private plugin: S3SyncPlugin) {
		super(app, plugin);
	}

	/** Flush any focused text fields before closing so edits aren't lost. */
	hide(): void {
		void this.flushPendingFields().catch((error: unknown) => {
			console.error('[S3 Sync] Could not save settings:', error);
			new Notice('Could not save settings.');
		});
		this.connectionDraft = null;
		super.hide();
	}

	private async flushPendingFields(): Promise<void> {
		const flushers = this.pendingFlushers;
		for (const flush of flushers) {
			await flush();
		}
	}

	private registerBlurSave(
		component: TextComponent | TextAreaComponent,
		apply: () => Promise<void>,
	): void {
		const run = async (): Promise<void> => {
			try {
				await apply();
			} catch (error) {
				console.error('[S3 Sync] Could not save setting:', error);
				new Notice('Could not save settings.');
			}
		};
		component.inputEl.addEventListener('blur', () => {
			void run();
		});
		this.pendingFlushers.push(run);
	}

	private async applyHiddenPaths(text: TextAreaComponent): Promise<void> {
		const requested = text
			.getValue()
			.split('\n')
			.map((pattern) => pattern.trim())
			.filter((pattern) => pattern.length > 0);
		const { accepted, rejected } = validateHiddenPatterns(requested, this.app.vault.configDir);
		const unchanged = rejected.length === 0
			&& accepted.length === this.plugin.settings.includeHiddenPaths.length
			&& accepted.every((pattern, index) => pattern === this.plugin.settings.includeHiddenPaths[index]);
		if (unchanged) return;

		if (rejected.length > 0) {
			new Notice(
				'Ignored hidden path patterns:\n'
				+ rejected.map((failure) => `${failure.pattern} — ${failure.reason}`).join('\n'),
			);
		}

		// Rewritten so the field shows what is actually stored; otherwise a
		// rejected line stays on screen looking as though it took effect.
		text.setValue(accepted.join('\n'));
		this.plugin.settings.includeHiddenPaths = accepted;
		await this.plugin.saveSettings();
		this.plugin.onSettingsChanged();
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		this.pendingFlushers = [];

		this.renderConnectionSection(containerEl);
		this.renderSyncSection(containerEl);
		this.renderAdvancedSection(containerEl);
	}

	private renderConnectionSection(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Connection').setHeading();

		this.connectionDraft ??= connectionOf(this.plugin.settings);
		const draft = this.connectionDraft;
		const actions: ButtonComponent[] = [];
		const refreshActions = (): void => {
			const dirty = !sameConnection(draft, connectionOf(this.plugin.settings));
			for (const button of actions) button.setDisabled(!dirty);
		};
		const bindText = (text: TextComponent, key: 'region' | 'bucket' | 'prefix'): void => {
			text.setValue(draft[key]);
			text.onChange((value) => {
				draft[key] = value.trim();
				refreshActions();
			});
		};
		const bindSecret = (el: HTMLElement, key: 'accessKeyIdSecret' | 'secretAccessKeySecret'): SecretComponent =>
			new SecretComponent(this.app, el).setValue(draft[key]).onChange((value) => {
				draft[key] = value;
				refreshActions();
			});

		new Setting(containerEl)
			.setName('Region')
			.setDesc('Region of the bucket, for example eu-central-1')
			.addText((text) => {
				text.setPlaceholder('eu-central-1');
				bindText(text, 'region');
			});

		new Setting(containerEl)
			.setName('Bucket')
			.setDesc('Name of your S3 bucket')
			.addText((text) => {
				text.setPlaceholder('bucket-name');
				bindText(text, 'bucket');
			});

		new Setting(containerEl)
			.setName('Prefix')
			.setDesc('Optional folder prefix inside the bucket (leave empty for bucket root)')
			.addText((text) => {
				text.setPlaceholder('notes/');
				bindText(text, 'prefix');
			});

		new Setting(containerEl)
			.setName('Access key ID')
			.setDesc('Keychain secret holding the access key ID')
			.addComponent((el) => bindSecret(el, 'accessKeyIdSecret'));

		new Setting(containerEl)
			.setName('Secret access key')
			.setDesc('Keychain secret holding the secret access key')
			.addComponent((el) => bindSecret(el, 'secretAccessKeySecret'));

		new Setting(containerEl)
			.setName('Test connection')
			.setDesc('Verify bucket access with the connection shown above, saved or not')
			.addButton((button) => {
				button.setButtonText('Test connection');
				button.onClick(async () => {
					try {
						new Notice(await this.plugin.testConnection({ ...draft }));
					} catch (error) {
						new Notice(error instanceof Error ? error.message : 'Connection failed');
					}
				});
			});

		new Setting(containerEl)
			.setName('Save connection')
			.setDesc('Sync keeps using the saved connection until you save. Leaving settings discards unsaved changes.')
			.addButton((button) => {
				actions.push(button);
				button.setButtonText('Discard');
				button.onClick(() => {
					this.connectionDraft = null;
					this.display();
				});
			})
			.addButton((button) => {
				actions.push(button);
				button.setCta();
				button.setButtonText('Save connection');
				button.onClick(async () => {
					try {
						await this.plugin.saveConnection({ ...draft });
						refreshActions();
						new Notice('Connection saved.');
					} catch (error) {
						new Notice(error instanceof Error ? error.message : 'Could not save the connection.');
					}
				});
			});

		refreshActions();
	}

	private renderSyncSection(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Sync').setHeading();

		new Setting(containerEl)
			.setName('Enable sync')
			.setDesc('Enable bi-directional vault synchronization')
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.syncEnabled);
				toggle.onChange(async (value) => {
					await this.flushPendingFields();
					this.plugin.settings.syncEnabled = value;
					await this.plugin.saveSettings();
					this.plugin.onSettingsChanged();
					this.display();
				});
			});

		if (!this.plugin.settings.syncEnabled) {
			return;
		}

		new Setting(containerEl)
			.setName('Auto-sync')
			.setDesc('Automatically sync after edits, when returning to Obsidian, and at regular intervals')
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.autoSyncEnabled);
				toggle.onChange(async (value) => {
					await this.flushPendingFields();
					this.plugin.settings.autoSyncEnabled = value;
					await this.plugin.saveSettings();
					this.plugin.onSettingsChanged();
					this.display();
				});
			});

		if (this.plugin.settings.autoSyncEnabled) {
			new Setting(containerEl)
				.setName('Sync interval')
				.setDesc('How often to automatically sync')
				.addDropdown((dropdown) => {
					for (const [value, name] of Object.entries(SYNC_INTERVAL_NAMES)) {
						dropdown.addOption(value, name);
					}
					dropdown.setValue(String(this.plugin.settings.syncIntervalMinutes));
					dropdown.onChange(async (value) => {
						this.plugin.settings.syncIntervalMinutes = Number.parseInt(
							value,
							10,
						) as SyncIntervalMinutes;
						await this.plugin.saveSettings();
						this.plugin.onSettingsChanged();
					});
				});
		}

		new Setting(containerEl)
			.setName('Sync on startup')
			.setDesc('Run one sync after the vault has finished loading')
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.syncOnStartup);
				toggle.onChange(async (value) => {
					this.plugin.settings.syncOnStartup = value;
					await this.plugin.saveSettings();
				});
			});
	}

	private renderAdvancedSection(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Advanced').setHeading();

		new Setting(containerEl)
			.setName('Abort if changed files exceed threshold')
			.setDesc(
				'Pauses sync when at least 5 already-synced files, and more than this percentage of them, would change. The first sync to a destination is exempt. Use 100 to disable the protection.',
			)
			.addText((text) => {
				text.setPlaceholder('50');
				text.setValue(String(this.plugin.settings.protectModifyPercentage));
				this.registerBlurSave(text, async () => {
					const parsed = Number.parseFloat(text.getValue());
					if (Number.isNaN(parsed)) {
						text.setValue(String(this.plugin.settings.protectModifyPercentage));
						return;
					}
					const clamped = Math.max(0, Math.min(100, parsed));
					text.setValue(String(clamped));
					if (clamped === this.plugin.settings.protectModifyPercentage) return;
					this.plugin.settings.protectModifyPercentage = clamped;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName('Exclude patterns')
			.setDesc('One glob pattern per line')
			.addTextArea((text) => {
				text.setPlaceholder('**/workspace*\n.trash/**');
				text.setValue(this.plugin.settings.excludePatterns.join('\n'));
				text.inputEl.rows = 6;
				this.registerBlurSave(text, async () => {
					const next = text
						.getValue()
						.split('\n')
						.map((p) => p.trim())
						.filter((p) => p.length > 0);
					const unchanged = next.length === this.plugin.settings.excludePatterns.length
						&& next.every((pattern, index) => pattern === this.plugin.settings.excludePatterns[index]);
					if (unchanged) return;
					this.plugin.settings.excludePatterns = next;
					await this.plugin.saveSettings();
					this.plugin.onSettingsChanged();
				});
			});

		new Setting(containerEl)
			.setName('Sync hidden folders')
			.setDesc(
				'One glob per line, each starting with a dot-prefixed folder (for example .claude/**). '
				+ 'Obsidian hides these from its vault index, so they sync as plain files and never '
				+ 'appear as notes. .git, .trash and the Obsidian config folder can never be added.',
			)
			.addTextArea((text) => {
				text.setPlaceholder('.claude/**\n.codex/**');
				text.setValue(this.plugin.settings.includeHiddenPaths.join('\n'));
				text.inputEl.rows = 4;
				this.registerBlurSave(text, () => this.applyHiddenPaths(text));
			});

		new Setting(containerEl)
			.setName('Reset sync journal')
			.setDesc('Clears remembered sync baselines for the current bucket and region. Use this after intentionally switching destinations.')
			.addButton((button) => {
				button.setWarning();
				button.setButtonText('Reset sync journal');
				button.onClick(async () => {
					await this.flushPendingFields();
					try {
						await this.plugin.resetSyncJournal();
						new Notice('Sync journal reset for the current destination.');
					} catch (error) {
						new Notice(error instanceof Error ? error.message : 'Failed to reset sync journal');
					}
				});
			});
	}
}
