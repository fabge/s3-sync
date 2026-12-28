import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
/** Runs the real engine, planner, executor, and journal on a temp directory and an in-memory S3. */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNodeVault } from '../../cli/NodeVault';
import { HttpResponse, RequestUrlFn, S3Provider } from '../../src/storage/S3Provider';
import { SyncEngine } from '../../src/sync/SyncEngine';
import { SyncJournal } from '../../src/sync/SyncJournal';
import { DEFAULT_SETTINGS, S3SyncSettings, SyncResult } from '../../src/types';

interface StoredObject {
	body: Buffer;
	etag: string;
	fingerprint?: string;
}

const FINGERPRINT_HEADER = 'x-amz-meta-obsidian-fingerprint';

function stored(content: string | Buffer, fingerprint?: string): StoredObject {
	const body = Buffer.from(content);
	return { body, etag: createHash('md5').update(body).digest('hex'), fingerprint };
}

function respond(status: number, options: { text?: string; headers?: Record<string, string>; body?: Buffer } = {}): HttpResponse {
	const body = new Uint8Array(options.body ?? Buffer.alloc(0));
	return { status, text: options.text ?? '', headers: options.headers ?? {}, arrayBuffer: body.buffer };
}

function createFakeS3(objects: Map<string, StoredObject>, deniedKeys: Set<string>): RequestUrlFn {
	return async ({ url, method, headers = {}, body }) => {
		const key = decodeURIComponent(new URL(url).pathname.slice(1));
		if (key === '') {
			const contents = [...objects].map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.body.byteLength}</Size><ETag>"${o.etag}"</ETag></Contents>`);
			return respond(200, { text: `<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join('')}</ListBucketResult>` });
		}
		if (deniedKeys.has(key)) return respond(403);

		const current = objects.get(key);
		if (headers['if-none-match'] && current) return respond(412);
		if (headers['if-match'] && headers['if-match'] !== `"${current?.etag}"`) return respond(412);

		if (method === 'PUT') {
			const next = stored(Buffer.from(body as ArrayBuffer), headers[FINGERPRINT_HEADER]);
			objects.set(key, next);
			return respond(200, { headers: { etag: `"${next.etag}"` } });
		}
		if (!current) return respond(404);
		if (method === 'DELETE') {
			objects.delete(key);
			return respond(204);
		}
		return respond(200, {
			body: current.body,
			headers: {
				etag: `"${current.etag}"`,
				...(current.fingerprint ? { [FINGERPRINT_HEADER]: current.fingerprint } : {}),
			},
		});
	};
}

describe('sync end to end', () => {
	let root: string;
	let objects: Map<string, StoredObject>;
	let deniedKeys: Set<string>;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), 's3-sync-test-'));
		objects = new Map();
		deniedKeys = new Set();
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	const write = (file: string, content: string): Promise<void> => fs.writeFile(path.join(root, file), content);
	const read = (file: string): Promise<string> => fs.readFile(path.join(root, file), 'utf8');

	async function sync(overrides: Partial<S3SyncSettings> = {}): Promise<SyncResult> {
		const settings = { ...DEFAULT_SETTINGS, bucket: 'test-bucket', ...overrides };
		const vault = createNodeVault(root);
		const journal = new SyncJournal(vault);
		await journal.initialize();
		const provider = new S3Provider(settings, {
			credentials: () => ({ accessKeyId: 'id', secretAccessKey: 'secret' }),
			requestFn: createFakeS3(objects, deniedKeys),
			retryBaseDelayMs: 1,
		});
		await vault.scan();
		return await new SyncEngine(vault, provider, journal, settings).sync();
	}

	it('keeps a user-owned REMOTE_ note, locally and in S3, when its sibling conflicts', async () => {
		await write('x.md', 'base');
		await write('REMOTE_x.md', 'my own note');
		await sync();

		await write('x.md', 'local edit');
		objects.set('x.md', stored('remote edit'));
		const result = await sync();
		await sync();

		expect(result.conflicts).toEqual([expect.objectContaining({ remoteArtifactPath: 'REMOTE_2_x.md' })]);
		expect(await read('x.md')).toBe('local edit');
		expect(await read('REMOTE_2_x.md')).toBe('remote edit');
		expect(await read('REMOTE_x.md')).toBe('my own note');
		expect(objects.get('REMOTE_x.md')?.body.toString()).toBe('my own note');
		expect(objects.has('REMOTE_2_x.md')).toBe(false);
	});

	it('adopts the same edit made on both sides instead of reporting a conflict', async () => {
		await write('x.md', 'base');
		await sync();

		await write('x.md', 'the same edit');
		objects.set('x.md', stored('the same edit'));

		expect((await sync()).conflicts).toEqual([]);
		expect(await read('x.md')).toBe('the same edit');
	});

	it('avoids a REMOTE_ name that matches an excluded local file', async () => {
		await write('x.md', 'local');
		await write('REMOTE_x.md', 'excluded note');
		objects.set('x.md', stored('remote'));

		await sync({ excludePatterns: ['REMOTE_*'] });

		expect(await read('REMOTE_x.md')).toBe('excluded note');
		expect(await read('REMOTE_2_x.md')).toBe('remote');
	});

	it('reuses the plain REMOTE_ name after the user deleted the previous copy', async () => {
		await write('x.md', 'local');
		objects.set('x.md', stored('remote one'));
		await sync();
		await fs.unlink(path.join(root, 'REMOTE_x.md'));
		objects.set('x.md', stored('remote two'));

		await sync();

		expect(await read('REMOTE_x.md')).toBe('remote two');
	});

	it('uploads healthy notes in one run despite many failing downloads', async () => {
		for (let i = 0; i < 6; i++) {
			objects.set(`a${i}.md`, stored('unreadable'));
			deniedKeys.add(`a${i}.md`);
		}
		for (let i = 0; i < 10; i++) await write(`note${i}.md`, `note ${i}`);

		const result = await sync();

		expect(result.filesUploaded).toBe(10);
		expect(result.errors).toHaveLength(6);
	});

	it('syncs routine edits in a small vault but pauses on a large change', async () => {
		const names = Array.from({ length: 6 }, (_, i) => `n${i}.md`);
		for (const name of names) await write(name, name);
		await sync();

		for (const name of names.slice(0, 4)) await write(name, `edited ${name}`);
		expect((await sync()).filesUploaded).toBe(4);

		for (const name of names) await write(name, `edited again ${name}`);
		expect((await sync()).exceededChangeLimit).toBe(true);
	});
});
