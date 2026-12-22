jest.mock('obsidian');

jest.mock('../../src/sync/SyncEngine', () => ({
	SyncEngine: jest.fn(),
}));

import { SyncScheduler } from '../../src/sync/SyncScheduler';
import { SyncEngine } from '../../src/sync/SyncEngine';
import {
	DEFAULT_SETTINGS,
	S3SyncSettings,
	SyncProgressCallback,
	SyncResult,
} from '../../src/types';

interface MockSyncEngine {
	isInProgress: jest.Mock<boolean, []>;
	sync: jest.Mock<Promise<SyncResult>, [SyncProgressCallback?]>;
}

interface SchedulerContext {
	syncEngine: SyncEngine;
	syncEngineMocks: MockSyncEngine;
	scheduler: SyncScheduler;
	settings: S3SyncSettings;
}

function createSettings(overrides: Partial<S3SyncSettings> = {}): S3SyncSettings {
	return {
		...DEFAULT_SETTINGS,
		syncEnabled: true,
		autoSyncEnabled: true,
		...overrides,
	};
}

function createSyncResult(overrides: Partial<SyncResult> = {}): SyncResult {
	return {
		completedAt: 200,
		filesUploaded: 1,
		filesDownloaded: 0,
		filesDeleted: 0,
		conflicts: [],
		errors: [],
		...overrides,
	};
}

function createSchedulerContext(overrides: Partial<S3SyncSettings> = {}): SchedulerContext {
	const settings = createSettings(overrides);
	const syncEngineMocks: MockSyncEngine = {
		isInProgress: jest.fn().mockReturnValue(false),
		sync: jest.fn().mockResolvedValue(createSyncResult()),
	};
	const syncEngine = syncEngineMocks as unknown as SyncEngine;
	const scheduler = new SyncScheduler(syncEngine, settings);

	return {
		syncEngine,
		syncEngineMocks,
		scheduler,
		settings,
	};
}

describe('SyncScheduler', () => {
	let setIntervalSpy: jest.SpiedFunction<typeof globalThis.setInterval>;
	let clearIntervalSpy: jest.SpiedFunction<typeof globalThis.clearInterval>;

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
		jest.clearAllMocks();
		Object.defineProperty(globalThis, 'window', {
			value: globalThis,
			configurable: true,
			writable: true,
		});
		setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
		clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');
	});

	afterEach(() => {
		setIntervalSpy.mockRestore();
		clearIntervalSpy.mockRestore();
		jest.useRealTimers();
	});

	describe('start and stop', () => {
		it('does not start when syncEnabled is false', () => {
			const { scheduler } = createSchedulerContext({ syncEnabled: false });

			scheduler.start();

			expect(setIntervalSpy).not.toHaveBeenCalled();
		});

		it('does not start when autoSyncEnabled is false', () => {
			const { scheduler } = createSchedulerContext({ autoSyncEnabled: false });

			scheduler.start();

			expect(setIntervalSpy).not.toHaveBeenCalled();
		});

		it('does not register a second interval when start is called twice', () => {
			const { scheduler } = createSchedulerContext();

			scheduler.start();
			scheduler.start();

			expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		});

		it('registers the interval using syncIntervalMinutes converted to milliseconds', () => {
			const { scheduler } = createSchedulerContext({ syncIntervalMinutes: 10 });

			scheduler.start();

			expect(setIntervalSpy).toHaveBeenCalledTimes(1);
			expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 600000);
		});

		it('clears the active interval and resets the scheduler state when stopped', () => {
			const { scheduler } = createSchedulerContext();

			scheduler.start();
			scheduler.stop();

			expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
		});

		it('does nothing when stop is called while the scheduler is not running', () => {
			const { scheduler } = createSchedulerContext();

			scheduler.stop();

			expect(clearIntervalSpy).not.toHaveBeenCalled();
		});
	});

	describe('scheduled ticks and trigger guards', () => {
		it('triggers scheduled syncs with auto source on each timer tick', () => {
			const { scheduler, settings } = createSchedulerContext();
			const triggerSyncSpy = jest.spyOn(scheduler, 'triggerSync').mockResolvedValue(null);

			scheduler.start();
			jest.advanceTimersByTime(settings.syncIntervalMinutes * 60 * 1000);
			jest.advanceTimersByTime(settings.syncIntervalMinutes * 60 * 1000);

			expect(triggerSyncSpy).toHaveBeenCalledTimes(2);
			expect(triggerSyncSpy).toHaveBeenNthCalledWith(1, 'auto');
			expect(triggerSyncSpy).toHaveBeenNthCalledWith(2, 'auto');
		});

		it('skips triggerSync when the sync engine reports an in-progress run', async () => {
			const { scheduler, syncEngineMocks } = createSchedulerContext();
			syncEngineMocks.isInProgress.mockReturnValue(true);

			const result = await scheduler.triggerSync();

			expect(result).toBeNull();
			expect(syncEngineMocks.sync).not.toHaveBeenCalled();
		});
	});

	describe('triggerSync callbacks', () => {
		it('calls onSyncStart before syncing and onSyncComplete with source after a successful sync', async () => {
			const { scheduler, syncEngineMocks } = createSchedulerContext();
			const events: string[] = [];
			const progressCallback: SyncProgressCallback = jest.fn();
			const result = createSyncResult({ filesUploaded: 2 });
			syncEngineMocks.sync.mockImplementation(async () => {
				events.push('sync');
				return result;
			});

			scheduler.setCallbacks({
				onSyncStart: (source) => {
					events.push(`start:${source}`);
				},
				onSyncProgress: progressCallback,
				onSyncComplete: (syncResult: SyncResult, source) => {
					events.push(`complete:${syncResult.filesUploaded}:${source}`);
				},
			});

			await scheduler.triggerSync('manual');

			expect(events).toEqual(['start:manual', 'sync', 'complete:2:manual']);
			expect(syncEngineMocks.sync).toHaveBeenCalledWith(progressCallback, undefined);
		});

		it('returns the SyncResult on success and null when the sync is skipped', async () => {
			const { scheduler, syncEngineMocks } = createSchedulerContext();
			const successResult = createSyncResult({ filesDownloaded: 3 });
			syncEngineMocks.sync.mockResolvedValue(successResult);

			await expect(scheduler.triggerSync()).resolves.toEqual(successResult);

			syncEngineMocks.isInProgress.mockReturnValue(true);
			await expect(scheduler.triggerSync()).resolves.toBeNull();
		});
	});

	describe('settings updates', () => {
		it('does not restart the timer itself; the next start uses the updated interval', () => {
			const { scheduler } = createSchedulerContext({ syncIntervalMinutes: 5 });

			scheduler.start();
			scheduler.updateSettings(createSettings({ syncIntervalMinutes: 10 }));

			expect(setIntervalSpy).toHaveBeenCalledTimes(1);
			expect(clearIntervalSpy).not.toHaveBeenCalled();

			scheduler.stop();
			scheduler.start();

			expect(setIntervalSpy).toHaveBeenNthCalledWith(2, expect.any(Function), 600000);
		});
	});

	describe('event-driven and foreground-resume triggers', () => {
		it('debounces rapid local edits into a single auto-sync', () => {
			const { scheduler } = createSchedulerContext();
			const triggerSyncSpy = jest.spyOn(scheduler, 'triggerSync').mockResolvedValue(null);

			scheduler.start();
			scheduler.notifyLocalChange();
			jest.advanceTimersByTime(5_000);
			scheduler.notifyLocalChange();
			jest.advanceTimersByTime(9_999);
			expect(triggerSyncSpy).not.toHaveBeenCalled();

			jest.advanceTimersByTime(1);
			expect(triggerSyncSpy).toHaveBeenCalledTimes(1);
			expect(triggerSyncSpy).toHaveBeenCalledWith('auto');
		});

		it('syncs an edit made during a running sync once that sync has finished', () => {
			const { scheduler, syncEngineMocks } = createSchedulerContext();
			syncEngineMocks.isInProgress.mockReturnValue(true);

			scheduler.start();
			scheduler.notifyLocalChange();
			jest.advanceTimersByTime(10_000);
			expect(syncEngineMocks.sync).not.toHaveBeenCalled();

			syncEngineMocks.isInProgress.mockReturnValue(false);
			jest.advanceTimersByTime(10_000);
			expect(syncEngineMocks.sync).toHaveBeenCalledTimes(1);
		});

		it('triggers auto-sync on foreground resume and respects cooldown', async () => {
			const { scheduler, syncEngineMocks } = createSchedulerContext();
			syncEngineMocks.sync.mockResolvedValue(createSyncResult());

			scheduler.start();
			scheduler.notifyResume();
			await Promise.resolve();
			await Promise.resolve();
			expect(syncEngineMocks.sync).toHaveBeenCalledTimes(1);

			// Immediate second resume within cooldown is ignored.
			scheduler.notifyResume();
			await Promise.resolve();
			expect(syncEngineMocks.sync).toHaveBeenCalledTimes(1);

			// After cooldown elapses, resume triggers again.
			jest.advanceTimersByTime(30_000);
			scheduler.notifyResume();
			await Promise.resolve();
			expect(syncEngineMocks.sync).toHaveBeenCalledTimes(2);
		});
	});
});
