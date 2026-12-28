/** Type definitions for the minimal AWS S3 sync plugin. */

export type SyncIntervalMinutes = 1 | 2 | 5 | 10 | 15 | 30;

export interface S3SyncSettings {
	region: string;
	bucket: string;
	/** Optional S3 key prefix (e.g. `notes/`). Empty syncs at bucket root. */
	prefix: string;
	/** Obsidian Keychain secret IDs; the credential values never touch data.json. */
	accessKeyIdSecret: string;
	secretAccessKeySecret: string;
	syncEnabled: boolean;
	autoSyncEnabled: boolean;
	syncIntervalMinutes: SyncIntervalMinutes;
	syncOnStartup: boolean;
	excludePatterns: string[];
	/**
	 * Globs opting dot-prefixed paths into sync. Obsidian hides these from its
	 * vault index, so they are enumerated and transferred through the vault
	 * adapter and never become notes. Empty means no hidden path syncs.
	 */
	includeHiddenPaths: string[];
	protectModifyPercentage: number;
}

export const DEFAULT_SETTINGS: S3SyncSettings = {
	region: 'eu-central-1',
	bucket: '',
	prefix: '',
	accessKeyIdSecret: '',
	secretAccessKeySecret: '',
	syncEnabled: false,
	autoSyncEnabled: false,
	syncIntervalMinutes: 5,
	syncOnStartup: false,
	excludePatterns: [],
	includeHiddenPaths: [],
	protectModifyPercentage: 50,
};

export type ConnectionSettings = Pick<
	S3SyncSettings,
	'region' | 'bucket' | 'prefix' | 'accessKeyIdSecret' | 'secretAccessKeySecret'
>;

export interface S3Credentials {
	accessKeyId: string;
	secretAccessKey: string;
}

export function cloneSettings(settings: S3SyncSettings): S3SyncSettings {
	return {
		...settings,
		excludePatterns: [...settings.excludePatterns],
		includeHiddenPaths: [...settings.includeHiddenPaths],
	};
}

export type SyncAction =
	| 'skip'
	| 'adopt'
	| 'upload'
	| 'download'
	| 'delete-local'
	| 'delete-remote'
	| 'rename-remote'
	| 'conflict'
	| 'forget';

export type ConflictMode = 'both' | 'local-only' | 'remote-only';

export interface SyncStateRecord {
	/** Canonical NFC vault-relative path. */
	path: string;
	contentFingerprint: string;
	localMtime: number;
	localSize: number;
	remoteEtag?: string;
}

export interface ConflictRecord {
	/** Canonical NFC vault-relative path. */
	path: string;
	mode: ConflictMode;
	remoteArtifactPath?: string;
	/** False between recording the conflict and finishing the REMOTE_ file write. */
	artifactWritten?: boolean;
	remoteEtag?: string;
	remoteFingerprint?: string;
}

export interface SyncPlanItem {
	/** Canonical NFC vault-relative path. */
	path: string;
	action: SyncAction;
	/** Exact local vault path when it differs from NFC (e.g. macOS/iOS NFD). */
	localPath?: string;
	/** Exact remote relative key when it differs from NFC. */
	remoteKey?: string;
	conflictMode?: ConflictMode;
	expectedRemoteEtag?: string;
	expectRemoteAbsent?: boolean;
	expectedLocalMtime?: number;
	expectedLocalSize?: number;
	expectLocalAbsent?: boolean;
	/** Content fingerprint already computed by the planner. */
	localFingerprint?: string;
	/** Free path for the `REMOTE_` copy of a `both` or `remote-only` conflict. */
	conflictArtifactPath?: string;
	/** The file at `conflictArtifactPath` is our own interrupted write and may be overwritten. */
	replaceConflictArtifact?: boolean;
	/** Source path/key/ETag when `action === 'rename-remote'`. */
	renameFromPath?: string;
	renameFromRemoteKey?: string;
	renameFromEtag?: string;
}

export interface SyncResult {
	completedAt: number;
	filesUploaded: number;
	filesDownloaded: number;
	filesDeleted: number;
	conflicts: ConflictRecord[];
	errors: SyncError[];
	/** The changed-files threshold stopped this sync; the user may choose to run it anyway. */
	exceededChangeLimit?: boolean;
}

export interface SyncOptions {
	ignoreChangeLimit?: boolean;
}

export interface SyncError {
	path: string;
	action: SyncAction;
	message: string;
	recoverable: boolean;
}

export type LocalClassification = 'L0' | 'L+' | 'L=' | 'LΔ';
export type RemoteClassification = 'R0' | 'R+' | 'R=' | 'RΔ';

export interface DecisionInput {
	path: string;
	local: LocalClassification;
	remote: RemoteClassification;
	conflictMode?: ConflictMode;
	conflictArtifactIncomplete?: boolean;
	hasConflictArtifacts: boolean;
	remoteChangedSinceConflict?: boolean;
	localFingerprint?: string;
	remoteFingerprint?: string;
}

export interface S3HeadResult {
	etag: string;
	fingerprint?: string;
}

export interface S3DownloadResult {
	content: Uint8Array;
	etag: string;
	fingerprint?: string;
}

export type SyncStatus =
	| 'idle'
	| 'synced'
	| 'syncing'
	| 'error'
	| 'conflicts'
	| 'disabled';

export interface SyncProgress {
	phase: 'scanning' | 'syncing';
	completed: number;
	total: number;
}

export type SyncProgressCallback = (progress: SyncProgress) => void;

export interface SyncState {
	status: SyncStatus;
	lastSyncTime: number | null;
	conflictCount: number;
	lastError: string | null;
	progress: SyncProgress | null;
}

export interface S3ObjectInfo {
	key: string;
	size: number;
	etag?: string;
}

export interface VaultFile {
	path: string;
	stat: { mtime: number; size: number };
}

export interface VaultFolder {
	path: string;
}

export type VaultEntry = VaultFile | VaultFolder;

export interface VaultLike {
	readonly configDir: string;
	getFiles(): VaultFile[];
	/** Allowlisted dot-prefixed files, which `getFiles` can never return. */
	getHiddenFiles(patterns: string[]): Promise<VaultFile[]>;
	getAbstractFileByPath(path: string): Promise<VaultEntry | null>;
	readBinary(file: VaultFile): Promise<ArrayBuffer>;
	modifyBinary(file: VaultFile, data: ArrayBuffer): Promise<VaultFile>;
	createBinary(path: string, data: ArrayBuffer): Promise<VaultFile>;
	createFolder(path: string): Promise<VaultFolder>;
	rename(entry: VaultEntry, newPath: string): Promise<void>;
	trashFile(file: VaultFile): Promise<void>;
	/** Read/write private plugin state files inside the plugin's config folder. */
	readPluginFile(relativePath: string): Promise<string | null>;
	writePluginFile(relativePath: string, content: string): Promise<void>;
}
