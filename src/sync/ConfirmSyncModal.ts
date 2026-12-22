import { App, Modal } from 'obsidian';

/** Asks before running a sync that exceeds the changed-files threshold. */
export class ConfirmSyncModal extends Modal {
	constructor(app: App, private message: string, private onConfirm: () => void) {
		super(app);
	}

	onOpen(): void {
		this.setTitle('Sync paused');
		this.contentEl.empty();
		this.contentEl.createEl('p', { text: this.message });

		const actions = this.contentEl.createDiv({ cls: 's3-sync-conflict-actions' });
		const confirm = actions.createEl('button', { cls: 'mod-warning', text: 'Sync anyway' });
		confirm.addEventListener('click', () => {
			this.close();
			this.onConfirm();
		});
		const cancel = actions.createEl('button', { text: 'Cancel' });
		cancel.addEventListener('click', () => this.close());
	}
}
