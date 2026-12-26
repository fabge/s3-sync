import { App, Modal } from 'obsidian';
import { ConflictMode, ConflictRecord } from '../types';

export type ConflictResolutionChoice = 'remote' | 'local';

const MODE_LABELS: Record<ConflictMode, string> = {
	both: 'Both edited',
	'local-only': 'Edited locally, deleted remotely',
	'remote-only': 'Deleted locally, edited remotely',
};

/** Lists unresolved conflicts with per-file actions and confirmed bulk resolution. */
export class SyncConflictModal extends Modal {
	private conflicts: ConflictRecord[] = [];
	private armedBulkChoice: ConflictResolutionChoice | null = null;

	constructor(
		app: App,
		private onSyncAgain: () => void,
		/** Returns the conflicts that remain, which include this one if it could not be resolved. */
		private onResolveOne: (path: string, choice: ConflictResolutionChoice) => Promise<ConflictRecord[]>,
		private onResolveAll: (choice: ConflictResolutionChoice) => void,
	) {
		super(app);
	}

	openFor(conflicts: ConflictRecord[]): void {
		this.conflicts = conflicts;
		this.armedBulkChoice = null;
		this.open();
	}

	onOpen(): void {
		this.render();
	}

	private render(): void {
		this.setTitle('S3 sync conflicts');
		this.contentEl.empty();

		if (this.conflicts.length === 0) {
			this.contentEl.createEl('p', { text: 'All conflicts resolved.' });
			const actions = this.contentEl.createDiv({ cls: 's3-sync-conflict-actions' });
			const syncButton = actions.createEl('button', { cls: 'mod-cta', text: 'Sync now' });
			syncButton.addEventListener('click', () => {
				this.close();
				this.onSyncAgain();
			});
			return;
		}

		this.contentEl.createEl('p', {
			text: `${this.conflicts.length} unresolved conflict(s). Your local files were left in place; remote versions are saved beside them with a REMOTE_ prefix where applicable.`,
		});

		const shown = this.conflicts.slice(0, 20);
		const more = this.conflicts.length - shown.length;
		const list = this.contentEl.createEl('ul', { cls: 's3-sync-conflict-paths' });
		for (const conflict of shown) {
			const row = list.createEl('li', { cls: 's3-sync-conflict-row' });
			const info = row.createDiv({ cls: 's3-sync-conflict-info' });
			info.createDiv({ cls: 's3-sync-conflict-path', text: conflict.path });
			info.createDiv({ cls: 's3-sync-conflict-mode', text: MODE_LABELS[conflict.mode] });

			const rowActions = row.createDiv({ cls: 's3-sync-conflict-row-actions' });
			const keepLocal = rowActions.createEl('button', { text: 'Keep local' });
			keepLocal.addEventListener('click', () => {
				void this.handleResolveOne(conflict.path, 'local');
			});
			const keepRemote = rowActions.createEl('button', { text: 'Keep remote' });
			keepRemote.addEventListener('click', () => {
				void this.handleResolveOne(conflict.path, 'remote');
			});
		}
		if (more > 0) {
			this.contentEl.createEl('p', { text: `And ${more} more…` });
		}

		const actions = this.contentEl.createDiv({ cls: 's3-sync-conflict-actions' });
		this.addBulkButton(actions, 'remote', 'Keep all remote', 'Confirm: keep all remote');
		this.addBulkButton(actions, 'local', 'Keep all local', 'Confirm: keep all local');

		const syncButton = actions.createEl('button', { cls: 'mod-cta', text: 'Sync again' });
		syncButton.addEventListener('click', () => {
			this.close();
			this.onSyncAgain();
		});
		const closeButton = actions.createEl('button', { text: 'Close' });
		closeButton.addEventListener('click', () => this.close());
	}

	private addBulkButton(
		container: HTMLElement,
		choice: ConflictResolutionChoice,
		label: string,
		confirmLabel: string,
	): void {
		const isArmed = this.armedBulkChoice === choice;
		const button = container.createEl('button', {
			cls: 'mod-warning',
			text: isArmed ? confirmLabel : label,
		});
		button.addEventListener('click', () => {
			if (this.armedBulkChoice !== choice) {
				this.armedBulkChoice = choice;
				this.render();
				return;
			}
			this.armedBulkChoice = null;
			this.close();
			this.onResolveAll(choice);
		});
	}

	private async handleResolveOne(path: string, choice: ConflictResolutionChoice): Promise<void> {
		this.conflicts = await this.onResolveOne(path, choice);
		this.armedBulkChoice = null;
		this.render();
	}
}
