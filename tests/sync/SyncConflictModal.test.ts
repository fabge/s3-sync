import { describe, expect, it, vi } from 'vitest';
import { App } from 'obsidian';
import { SyncConflictModal } from '../../src/sync/SyncConflictModal';
import { ConflictRecord } from '../../src/types';

class FakeElement {
	text = '';
	children: FakeElement[] = [];
	private onClick: () => void = () => {};

	createEl(_tag: string, options: { text?: string } = {}): FakeElement {
		const child = new FakeElement();
		child.text = options.text ?? '';
		this.children.push(child);
		return child;
	}

	createDiv(options: { text?: string } = {}): FakeElement {
		return this.createEl('div', options);
	}

	empty(): void {
		this.children = [];
	}

	addEventListener(_event: string, handler: () => void): void {
		this.onClick = handler;
	}

	click(): void {
		this.onClick();
	}

	all(): FakeElement[] {
		return [this, ...this.children.flatMap((child) => child.all())];
	}
}

const conflicts: ConflictRecord[] = [
	{ path: 'a.md', mode: 'both' },
	{ path: 'b.md', mode: 'local-only' },
];

/** Opens the modal, keeps the first file's local version, and returns the texts then shown. */
async function textsAfterResolvingFirst(remaining: ConflictRecord[]): Promise<string[]> {
	const contentEl = new FakeElement();
	const onResolveOne = vi.fn().mockResolvedValue(remaining);
	const modal = new SyncConflictModal(new App(), vi.fn(), onResolveOne, vi.fn());
	Object.assign(modal, { contentEl });
	modal.openFor(conflicts);

	contentEl.all().find((element) => element.text === 'Keep local')!.click();
	await new Promise(setImmediate);

	expect(onResolveOne).toHaveBeenCalledWith('a.md', 'local');
	return contentEl.all().map((element) => element.text);
}

describe('SyncConflictModal', () => {
	it('removes a resolved conflict', async () => {
		const texts = await textsAfterResolvingFirst([conflicts[1]!]);
		expect(texts).not.toContain('a.md');
		expect(texts).toContain('b.md');
	});

	it('keeps a conflict that could not be resolved', async () => {
		expect(await textsAfterResolvingFirst(conflicts)).toContain('a.md');
	});

	it('says so once none are left', async () => {
		expect(await textsAfterResolvingFirst([])).toContain('All conflicts resolved.');
	});
});
