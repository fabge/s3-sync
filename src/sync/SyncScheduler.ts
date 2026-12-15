/** Periodic sync timer wrapper. */

import { SyncEngine } from './SyncEngine';
import {
	cloneSettings,
	S3SyncSettings,
	SyncProgressCallback,
	SyncResult,
} from '../types';

export type SyncTriggerSource = 'manual' | 'auto';

export class SyncScheduler {
	private intervalId: number | null = null;
	private isEnabled = false;
	private settings: S3SyncSettings;

	private onSyncStart?: (source: SyncTriggerSource) => void;
	private onSyncProgress?: SyncProgressCallback;
	private onSyncComplete?: (result: SyncResult, source: SyncTriggerSource) => void;

	constructor(
		private syncEngine: SyncEngine,
		settings: S3SyncSettings,
	) {
		this.settings = cloneSettings(settings);
	}

	setCallbacks(callbacks: {
		onSyncStart?: (source: SyncTriggerSource) => void;
		onSyncProgress?: SyncProgressCallback;
		onSyncComplete?: (result: SyncResult, source: SyncTriggerSource) => void;
	}): void {
		this.onSyncStart = callbacks.onSyncStart;
		this.onSyncProgress = callbacks.onSyncProgress;
		this.onSyncComplete = callbacks.onSyncComplete;
	}

	/** Only stores the settings; main restarts the scheduler on settings changes. */
	updateSettings(settings: S3SyncSettings): void {
		this.settings = cloneSettings(settings);
	}

	start(): void {
		if (this.isEnabled) return;
		if (!this.settings.syncEnabled || !this.settings.autoSyncEnabled) return;

		this.isEnabled = true;
		const intervalMs = this.settings.syncIntervalMinutes * 60 * 1000;

		this.intervalId = window.setInterval(() => {
			void this.triggerSync('auto');
		}, intervalMs);
	}

	stop(): void {
		if (!this.isEnabled) return;
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
		this.isEnabled = false;
	}

	async triggerSync(source: SyncTriggerSource = 'manual'): Promise<SyncResult | null> {
		if (this.syncEngine.isInProgress()) {
			return null;
		}

		this.onSyncStart?.(source);

		const result = await this.syncEngine.sync(this.onSyncProgress);
		this.onSyncComplete?.(result, source);
		return result;
	}
}
