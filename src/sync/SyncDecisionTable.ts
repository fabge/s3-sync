/**
 * Deterministic three-way sync decision table; all I/O stays in planner/executor.
 *
 * Each file is classified independently on both sides relative to the journal baseline:
 * - `L0 / R0` — absent (never existed or already deleted)
 * - `L+ / R+` — new (no baseline record exists)
 * - `L= / R=` — unchanged (matches baseline fingerprint/mtime)
 * - `LΔ / RΔ` — modified (differs from baseline)
 */

import {
	ConflictMode,
	DecisionInput,
	SyncAction,
	SyncPlanItem,
} from '../types';

export function decide(input: DecisionInput): SyncPlanItem {
	if (input.conflictMode !== undefined) {
		return decideConflictMode(input);
	}

	if (input.local === 'L+' || input.remote === 'R+') {
		return decideNoBaseline(input);
	}

	return decideWithBaseline(input);
}

/**
 * Mode 1 — unresolved conflict.
 *
 * - `local-only` (local edited, remote deleted) keeps the local file in place
 *   with no artifact file; it stays skipped until the user resolves it in the
 *   conflict modal or deletes the local file (which resolves to `forget`).
 * - `both` and `remote-only` write a `REMOTE_<file>` sibling while leaving the
 *   local file untouched in place. While `REMOTE_<file>` exists, sync skips the
 *   path. Once the user deletes `REMOTE_<file>`:
 *   - if the local file exists and matches remote → `adopt`
 *   - if the remote changed since the conflict was recorded → new `both` conflict
 *   - if the local file exists and differs → `upload`
 *   - if local is absent and remote exists → `download` (safe restore)
 *   - if both absent → `forget`
 */
function decideConflictMode(input: DecisionInput): SyncPlanItem {
	if (input.conflictMode === 'local-only') {
		if (input.local === 'L0' && input.remote === 'R0') {
			return plan(input.path, 'forget');
		}
		return plan(input.path, 'skip');
	}

	// App was killed before finishing the REMOTE_ file write: re-run conflict
	// even if a partial REMOTE_ file exists, never treat it as user-resolved.
	if (input.conflictArtifactIncomplete && input.conflictMode) {
		if (input.remote === 'R0') {
			return input.local === 'L0' ? plan(input.path, 'forget') : planConflict(input.path, 'local-only');
		}
		return planConflict(input.path, input.conflictMode);
	}

	if (input.hasConflictArtifacts) {
		return plan(input.path, 'skip');
	}

	if (input.local !== 'L0') {
		if (input.remote !== 'R0' && fingerprintsMatch(input)) {
			return plan(input.path, 'adopt');
		}
		if (input.remoteChangedSinceConflict) {
			return planConflict(input.path, 'both');
		}
		return plan(input.path, 'upload');
	}

	if (input.remote !== 'R0') {
		return plan(input.path, 'download');
	}

	return plan(input.path, 'forget');
}

function decideNoBaseline(input: DecisionInput): SyncPlanItem {
	const { local, remote, path } = input;

	if (local === 'L+' && remote === 'R0') {
		return plan(path, 'upload');
	}

	if (local === 'L0' && remote === 'R+') {
		return plan(path, 'download');
	}

	if (local === 'L+' && remote === 'R+') {
		if (fingerprintsMatch(input)) {
			return plan(path, 'adopt');
		}
		return planConflict(path, 'both');
	}

	return plan(path, 'skip');
}

function decideWithBaseline(input: DecisionInput): SyncPlanItem {
	const { local, remote, path } = input;

	if (local === 'L=' && remote === 'R=') {
		return plan(path, 'skip');
	}

	if (local === 'LΔ' && remote === 'R=') {
		return plan(path, 'upload');
	}

	if (local === 'L=' && remote === 'RΔ') {
		return plan(path, 'download');
	}

	if (local === 'LΔ' && remote === 'RΔ') {
		if (fingerprintsMatch(input)) {
			return plan(path, 'adopt');
		}
		return planConflict(path, 'both');
	}

	if (local === 'L0' && remote === 'R=') {
		return plan(path, 'delete-remote');
	}

	if (local === 'L=' && remote === 'R0') {
		return plan(path, 'delete-local');
	}

	if (local === 'L0' && remote === 'R0') {
		return plan(path, 'forget');
	}

	if (local === 'LΔ' && remote === 'R0') {
		return planConflict(path, 'local-only');
	}

	if (local === 'L0' && remote === 'RΔ') {
		return planConflict(path, 'remote-only');
	}

	return plan(path, 'skip');
}

function fingerprintsMatch(input: DecisionInput): boolean {
	return (
		input.localFingerprint !== undefined &&
		input.remoteFingerprint !== undefined &&
		input.localFingerprint === input.remoteFingerprint
	);
}

function plan(path: string, action: SyncAction): SyncPlanItem {
	return { path, action };
}

function planConflict(path: string, mode: ConflictMode): SyncPlanItem {
	return { path, action: 'conflict', conflictMode: mode };
}
