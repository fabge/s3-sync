/** Sync trigger coordinator: periodic timer, debounced local edits, and foreground resume. */

import { SyncEngine } from './SyncEngine';
import {
	cloneSettings,
	S3SyncSettings,
	SyncOptions,
	SyncProgressCallback,
	SyncResult,
} from '../types';

export type SyncTriggerSource = 'manual' | 'auto';

const DEFAULT_DEBOUNCE_MS = 10_000;
const DEFAULT_RESUME_COOLDOWN_MS = 30_000;

export interface SyncSchedulerOptions {
	debounceMs?: number;
	resumeCooldownMs?: number;
}

export class SyncScheduler {
	private intervalId: ReturnType<typeof setInterval> | null = null;
	private debounceId: ReturnType<typeof setTimeout> | null = null;
	private isEnabled = false;
	private lastCompletedAt = 0;
	private settings: S3SyncSettings;
	private debounceMs: number;
	private resumeCooldownMs: number;

	private onSyncStart?: (source: SyncTriggerSource) => void;
	private onSyncProgress?: SyncProgressCallback;
	private onSyncComplete?: (result: SyncResult, source: SyncTriggerSource) => void;

	constructor(
		private syncEngine: SyncEngine,
		settings: S3SyncSettings,
		options?: SyncSchedulerOptions,
	) {
		this.settings = cloneSettings(settings);
		this.debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		this.resumeCooldownMs = options?.resumeCooldownMs ?? DEFAULT_RESUME_COOLDOWN_MS;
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

	updateSettings(settings: S3SyncSettings): void {
		this.settings = cloneSettings(settings);
	}

	start(): void {
		if (this.isEnabled) return;
		if (!this.settings.syncEnabled || !this.settings.autoSyncEnabled) return;

		this.isEnabled = true;
		const intervalMs = this.settings.syncIntervalMinutes * 60 * 1000;

		this.intervalId = setInterval(() => {
			void this.triggerSync('auto');
		}, intervalMs);
	}

	stop(): void {
		if (this.debounceId !== null) {
			clearTimeout(this.debounceId);
			this.debounceId = null;
		}
		if (!this.isEnabled) return;
		if (this.intervalId !== null) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}
		this.isEnabled = false;
	}

	/** Schedule a debounced auto-sync after a local vault edit, waiting out a running sync. */
	notifyLocalChange(): void {
		if (!this.isEnabled || !this.settings.syncEnabled || !this.settings.autoSyncEnabled) {
			return;
		}
		if (this.debounceId !== null) {
			clearTimeout(this.debounceId);
		}
		this.debounceId = setTimeout(() => {
			this.debounceId = null;
			if (this.syncEngine.isInProgress()) {
				this.notifyLocalChange();
				return;
			}
			void this.triggerSync('auto');
		}, this.debounceMs);
	}

	/**
	 * Trigger a sync when the app returns to the foreground (critical on iOS
	 * where backgrounding pauses timers), throttled by a short cooldown so
	 * rapid window switching on desktop doesn't spam S3.
	 */
	notifyResume(): void {
		if (!this.isEnabled || !this.settings.syncEnabled || !this.settings.autoSyncEnabled) {
			return;
		}
		if (this.syncEngine.isInProgress()) return;
		if (Date.now() - this.lastCompletedAt < this.resumeCooldownMs) return;
		void this.triggerSync('auto');
	}

	async triggerSync(source: SyncTriggerSource = 'manual', options?: SyncOptions): Promise<SyncResult | null> {
		if (this.syncEngine.isInProgress()) {
			return null;
		}
		if (this.debounceId !== null) {
			clearTimeout(this.debounceId);
			this.debounceId = null;
		}

		this.onSyncStart?.(source);

		const result = await this.syncEngine.sync(this.onSyncProgress, options);
		this.lastCompletedAt = Date.now();
		this.onSyncComplete?.(result, source);
		return result;
	}
}
