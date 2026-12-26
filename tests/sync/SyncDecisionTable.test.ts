import { describe, expect, it } from 'vitest';
import { decide } from '../../src/sync/SyncDecisionTable';
import { DecisionInput, SyncPlanItem } from '../../src/types';

function input(overrides: Partial<DecisionInput> = {}): DecisionInput {
	return {
		path: 'test.md',
		local: 'L=',
		remote: 'R=',
		hasConflictArtifacts: false,
		...overrides,
	};
}

function expectAction(item: SyncPlanItem, action: string): void {
	expect(item.action).toBe(action);
}

describe('SyncDecisionTable', () => {
	describe('unresolved conflict mode', () => {
		it('skips when REMOTE_ artifact is still present', () => {
			expectAction(decide(input({
				conflictMode: 'both',
				hasConflictArtifacts: true,
			})), 'skip');
		});

		it('skips local-only conflict while local file remains', () => {
			expectAction(decide(input({
				conflictMode: 'local-only',
				hasConflictArtifacts: false,
				local: 'LΔ',
				remote: 'R0',
			})), 'skip');
		});

		it('re-runs conflict when artifactWritten is false (crashed mid-write), even if a partial REMOTE_ file exists', () => {
			for (const hasConflictArtifacts of [false, true]) {
				const result = decide(input({
					conflictMode: 'both',
					conflictArtifactIncomplete: true,
					hasConflictArtifacts,
					local: 'LΔ',
					remote: 'RΔ',
				}));
				expectAction(result, 'conflict');
				expect(result.conflictMode).toBe('both');
			}
		});

		it('forgets local-only conflict if user deleted local file too', () => {
			expectAction(decide(input({
				conflictMode: 'local-only',
				hasConflictArtifacts: false,
				local: 'L0',
				remote: 'R0',
			})), 'forget');
		});

		it('uploads when REMOTE_ artifact was deleted and local differs', () => {
			expectAction(decide(input({
				conflictMode: 'both',
				hasConflictArtifacts: false,
				local: 'LΔ',
				remote: 'R=',
				localFingerprint: 'sha256:local',
				remoteFingerprint: 'sha256:remote',
			})), 'upload');
		});

		it('re-conflicts when REMOTE_ artifact was deleted but the remote changed since', () => {
			const item = decide(input({
				conflictMode: 'both',
				hasConflictArtifacts: false,
				remoteChangedSinceConflict: true,
				local: 'LΔ',
				remote: 'RΔ',
				localFingerprint: 'sha256:local',
				remoteFingerprint: 'sha256:remote',
			}));
			expectAction(item, 'conflict');
			expect(item.conflictMode).toBe('both');
		});

		it('adopts when REMOTE_ artifact was deleted and local matches remote', () => {
			expectAction(decide(input({
				conflictMode: 'both',
				hasConflictArtifacts: false,
				local: 'LΔ',
				remote: 'R=',
				localFingerprint: 'sha256:same',
				remoteFingerprint: 'sha256:same',
			})), 'adopt');
		});

		it('restores remote when REMOTE_ artifact and local file are both gone', () => {
			expectAction(decide(input({
				conflictMode: 'both',
				hasConflictArtifacts: false,
				local: 'L0',
				remote: 'R=',
			})), 'download');
		});

		it('forgets when conflict resolved and both sides absent', () => {
			expectAction(decide(input({
				conflictMode: 'both',
				hasConflictArtifacts: false,
				local: 'L0',
				remote: 'R0',
			})), 'forget');
		});
	});

	describe('no baseline (first sync)', () => {
		it('uploads L+/R0', () => {
			expectAction(decide(input({ local: 'L+', remote: 'R0' })), 'upload');
		});

		it('downloads L0/R+', () => {
			expectAction(decide(input({ local: 'L0', remote: 'R+' })), 'download');
		});

		it('adopts L+/R+ with matching fingerprints', () => {
			expectAction(decide(input({
				local: 'L+',
				remote: 'R+',
				localFingerprint: 'sha256:abc',
				remoteFingerprint: 'sha256:abc',
			})), 'adopt');
		});

		it('conflicts L+/R+ with different fingerprints', () => {
			const result = decide(input({
				local: 'L+',
				remote: 'R+',
				localFingerprint: 'sha256:abc',
				remoteFingerprint: 'sha256:def',
			}));
			expectAction(result, 'conflict');
			expect(result.conflictMode).toBe('both');
		});

		it('conflicts L+/R+ when fingerprints are missing', () => {
			const result = decide(input({ local: 'L+', remote: 'R+' }));
			expectAction(result, 'conflict');
			expect(result.conflictMode).toBe('both');
		});
	});

	describe('baseline exists — standard three-way', () => {
		it('skips L=/R=', () => {
			expectAction(decide(input({ local: 'L=', remote: 'R=' })), 'skip');
		});

		it('uploads LΔ/R=', () => {
			expectAction(decide(input({ local: 'LΔ', remote: 'R=' })), 'upload');
		});

		it('downloads L=/RΔ', () => {
			expectAction(decide(input({ local: 'L=', remote: 'RΔ' })), 'download');
		});

		it('adopts LΔ/RΔ with matching fingerprints', () => {
			expectAction(decide(input({
				local: 'LΔ',
				remote: 'RΔ',
				localFingerprint: 'sha256:same',
				remoteFingerprint: 'sha256:same',
			})), 'adopt');
		});

		it('conflicts LΔ/RΔ with different fingerprints', () => {
			const result = decide(input({
				local: 'LΔ',
				remote: 'RΔ',
				localFingerprint: 'sha256:aaa',
				remoteFingerprint: 'sha256:bbb',
			}));
			expectAction(result, 'conflict');
			expect(result.conflictMode).toBe('both');
		});

		it('deletes remote L0/R=', () => {
			expectAction(decide(input({ local: 'L0', remote: 'R=' })), 'delete-remote');
		});

		it('deletes local L=/R0', () => {
			expectAction(decide(input({ local: 'L=', remote: 'R0' })), 'delete-local');
		});

		it('forgets L0/R0 (both deleted)', () => {
			expectAction(decide(input({ local: 'L0', remote: 'R0' })), 'forget');
		});

		it('conflicts LΔ/R0 (local modified, remote deleted)', () => {
			const result = decide(input({ local: 'LΔ', remote: 'R0' }));
			expectAction(result, 'conflict');
			expect(result.conflictMode).toBe('local-only');
		});

		it('conflicts L0/RΔ (remote modified, local deleted)', () => {
			const result = decide(input({ local: 'L0', remote: 'RΔ' }));
			expectAction(result, 'conflict');
			expect(result.conflictMode).toBe('remote-only');
		});
	});
});
