import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNodeVault } from '../../cli/NodeVault';

describe('NodeVault', () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-sync-cli-test-'));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it('scans visible files and skips dot-prefixed entries', async () => {
		await fs.mkdir(path.join(tempDir, 'notes'), { recursive: true });
		await fs.mkdir(path.join(tempDir, '.obsidian'), { recursive: true });
		await fs.writeFile(path.join(tempDir, 'notes', 'hello.md'), 'hi');
		await fs.writeFile(path.join(tempDir, '.obsidian', 'data.json'), '{}');

		const vault = createNodeVault(tempDir);
		await vault.scan();

		expect(vault.getFiles().map((f) => f.path)).toEqual(['notes/hello.md']);
	});

	it('walks allowlisted hidden folders while pruning .git and .trash', async () => {
		await fs.mkdir(path.join(tempDir, '.claude', 'skills'), { recursive: true });
		await fs.mkdir(path.join(tempDir, '.claude', '.git'), { recursive: true });
		await fs.writeFile(path.join(tempDir, '.claude', 'skills', 'a.md'), 'skill');
		await fs.writeFile(path.join(tempDir, '.claude', '.git', 'HEAD'), 'ref');

		const vault = createNodeVault(tempDir);
		const hidden = await vault.getHiddenFiles(['.claude/**']);

		expect(hidden.map((f) => f.path)).toEqual(['.claude/skills/a.md']);
	});

	it('moves trashed files into .trash instead of deleting them', async () => {
		await fs.mkdir(path.join(tempDir, 'notes'), { recursive: true });
		await fs.writeFile(path.join(tempDir, 'notes', 'old.md'), 'bye');

		const vault = createNodeVault(tempDir);
		await vault.scan();
		const file = vault.getFiles()[0]!;
		await vault.trashFile(file);

		await expect(fs.access(path.join(tempDir, 'notes', 'old.md'))).rejects.toThrow();
		expect(await fs.readFile(path.join(tempDir, '.trash', 'notes', 'old.md'), 'utf8')).toBe('bye');
	});

	it('reads and atomically writes plugin files inside .obsidian/plugins/s3-sync', async () => {
		const vault = createNodeVault(tempDir);
		expect(await vault.readPluginFile('journal.json')).toBeNull();

		await vault.writePluginFile('journal.json', '{"version":1}');
		expect(await vault.readPluginFile('journal.json')).toBe('{"version":1}');
		await expect(
			fs.access(path.join(tempDir, '.obsidian', 'plugins', 's3-sync', 'journal.json.tmp')),
		).rejects.toThrow();
	});

	it('rejects paths that escape the vault root', async () => {
		const vault = createNodeVault(tempDir);
		await expect(vault.createBinary('../escape.md', new ArrayBuffer(1))).rejects.toThrow(/escapes vault root/);
	});

	it('aborts scan with an error when encountering a symlink instead of treating it as deleted', async () => {
		await fs.writeFile(path.join(tempDir, 'target.md'), 'real');
		await fs.symlink(path.join(tempDir, 'target.md'), path.join(tempDir, 'link.md'));

		const vault = createNodeVault(tempDir);
		await expect(vault.scan()).rejects.toThrow(/Symlink not supported at link\.md/);
	});

	it('reads empty and small files into exact-length ArrayBuffers without pooled slab bytes', async () => {
		await fs.writeFile(path.join(tempDir, 'empty.md'), '');
		await fs.writeFile(path.join(tempDir, 'small.md'), 'abc');

		const vault = createNodeVault(tempDir);
		await vault.scan();
		const byPath = new Map(vault.getFiles().map((f) => [f.path, f]));

		const emptyBuf = await vault.readBinary(byPath.get('empty.md')!);
		expect(emptyBuf.byteLength).toBe(0);

		const smallBuf = await vault.readBinary(byPath.get('small.md')!);
		expect(smallBuf.byteLength).toBe(3);
		expect(Buffer.from(smallBuf).toString('utf8')).toBe('abc');
	});
});
