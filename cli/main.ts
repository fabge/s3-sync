#!/usr/bin/env node
/** Headless CLI for s3-sync (shares the exact same sync core and journal format as the Obsidian plugin). */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { S3Credentials, S3SyncSettings } from '../src/types';
import { S3Provider } from '../src/storage/S3Provider';
import { SyncJournal } from '../src/sync/SyncJournal';
import { SyncEngine } from '../src/sync/SyncEngine';
import { parsePersistedSettings } from '../src/persistedSettings';
import { createNodeVault } from './NodeVault';
import { fetchRequest } from './fetchRequest';

const USAGE = `Usage: s3-sync <command> [options]

Commands:
  sync                       Run one bi-directional sync cycle
  test                       Test S3 credentials and bucket access
  conflicts                  List unresolved conflicts
  resolve <local|remote>     Resolve conflicts (all, or one with --path)
  reset                      Reset sync journal for the current destination

Options:
  --vault <dir>              Path to the vault directory (default: current directory)
  --init                     Allow initializing a directory that has no .obsidian folder yet
  --path <file>              Single conflict path for \`resolve\`
  --force                    Let \`sync\` exceed the changed-files threshold
  --json                     Print JSON output
  -h, --help                 Show this help

Configuration:
  Reads <vault>/.obsidian/plugins/s3-sync/data.json if present, then overrides
  the destination with S3_SYNC_REGION, S3_SYNC_BUCKET, and S3_SYNC_PREFIX.
  Credentials come only from S3_SYNC_ACCESS_KEY_ID and S3_SYNC_SECRET_ACCESS_KEY.`;

async function loadSettings(vaultRoot: string, configDir: string): Promise<S3SyncSettings> {
	const dataPath = path.join(vaultRoot, configDir, 'plugins', 's3-sync', 'data.json');
	let persisted: Partial<S3SyncSettings> = {};
	try {
		const raw = await fs.readFile(dataPath, 'utf8');
		persisted = JSON.parse(raw) as Partial<S3SyncSettings>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
	}

	const env = process.env;
	const { settings, warnings } = parsePersistedSettings(persisted, configDir);
	for (const warning of warnings) console.error(`Warning: ${warning}`);
	return {
		...settings,
		region: env.S3_SYNC_REGION ?? settings.region,
		bucket: env.S3_SYNC_BUCKET ?? settings.bucket,
		prefix: env.S3_SYNC_PREFIX ?? settings.prefix,
	};
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Prevent overlapping cron/systemd runs on the same vault. */
async function withLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
	await fs.mkdir(path.dirname(lockPath), { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await fs.open(lockPath, 'wx');
			await handle.writeFile(`${process.pid}\n`);
			await handle.close();
			try {
				return await fn();
			} finally {
				await fs.unlink(lockPath).catch(() => {});
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			const raw = await fs.readFile(lockPath, 'utf8').catch(() => '');
			const pid = Number.parseInt(raw.trim(), 10);
			if (Number.isFinite(pid) && isProcessAlive(pid)) {
				throw new Error(`Another s3-sync process (PID ${pid}) is already running on this vault.`);
			}
			// Stale lockfile from a killed process; remove and retry once.
			await fs.unlink(lockPath).catch(() => {});
		}
	}
	throw new Error('Could not acquire sync lock.');
}

async function ensureVaultDirectory(vaultRoot: string, configDir: string, init: boolean): Promise<void> {
	const configPath = path.join(vaultRoot, configDir);
	try {
		const st = await fs.stat(configPath);
		if (st.isDirectory()) return;
	} catch {
		// Missing config dir; handled below.
	}

	if (init) {
		await fs.mkdir(configPath, { recursive: true });
		return;
	}

	throw new Error(
		`"${vaultRoot}" does not look like an Obsidian vault (missing ${configDir} folder). `
		+ 'Pass --init to initialize a new vault directory.',
	);
}

async function main(): Promise<void> {
	const { values: args, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			vault: { type: 'string', default: '.' },
			path: { type: 'string' },
			init: { type: 'boolean', default: false },
			force: { type: 'boolean', default: false },
			json: { type: 'boolean', default: false },
			help: { type: 'boolean', short: 'h', default: false },
		},
	});
	const command = positionals[0];
	if (args.help || !command) {
		console.log(USAGE);
		process.exit(args.help ? 0 : 1);
	}

	const vaultRoot = path.resolve(args.vault);
	const configDir = '.obsidian';
	if (command !== 'test') {
		await ensureVaultDirectory(vaultRoot, configDir, args.init);
	}
	const settings = await loadSettings(vaultRoot, configDir);
	const vault = createNodeVault(vaultRoot, configDir);
	const credentials: S3Credentials = {
		accessKeyId: process.env.S3_SYNC_ACCESS_KEY_ID ?? '',
		secretAccessKey: process.env.S3_SYNC_SECRET_ACCESS_KEY ?? '',
	};
	const s3Provider = new S3Provider(settings, { requestFn: fetchRequest, credentials: () => credentials });
	const journal = new SyncJournal(vault);
	const engine = new SyncEngine(vault, s3Provider, journal, settings);
	const lockPath = path.join(vaultRoot, configDir, 'plugins', 's3-sync', 'sync.lock');
	const withVaultLock = <T>(fn: () => Promise<T>): Promise<T> => withLock(lockPath, async () => {
		await journal.initialize();
		return await fn();
	});

	switch (command) {
		case 'test': {
			const message = await s3Provider.testConnection();
			console.log(args.json ? JSON.stringify({ ok: true, message }) : message);
			return;
		}

		case 'conflicts': {
			await journal.initialize();
			const conflicts = await journal.getAllConflicts();
			if (args.json) {
				console.log(JSON.stringify(conflicts, null, 2));
			} else if (conflicts.length === 0) {
				console.log('No unresolved conflicts.');
			} else {
				for (const c of conflicts) {
					console.log(`${c.mode}\t${c.path}`);
				}
			}
			process.exit(conflicts.length > 0 ? 2 : 0);
		}

		case 'reset': {
			await withVaultLock(() => engine.resetJournalForCurrentDestination());
			const message = 'Sync journal reset for the current destination.';
			console.log(args.json ? JSON.stringify({ ok: true, message }) : message);
			return;
		}

		case 'resolve': {
			const choice = positionals[1];
			if (choice !== 'local' && choice !== 'remote') {
				console.error('Expected `resolve local` or `resolve remote`.');
				process.exit(1);
			}
			const count = await withVaultLock(async () => {
				if (args.path) {
					return (await engine.resolveConflict(args.path, choice)) ? 1 : 0;
				}
				return await engine.resolveAllConflicts(choice);
			});
			const message = `Resolved ${count} conflict(s) keeping ${choice}. Run \`s3-sync sync\` to apply.`;
			console.log(args.json ? JSON.stringify({ resolved: count, choice }) : message);
			return;
		}

		case 'sync': {
			const result = await withVaultLock(async () => {
				await vault.scan();
				return await engine.sync(undefined, { ignoreChangeLimit: args.force });
			});
			if (args.json) {
				console.log(JSON.stringify(result, null, 2));
			} else {
				for (const error of result.errors) {
					console.error(`Error (${error.action} ${error.path || 'sync'}): ${error.message}`);
				}
				const total = result.filesUploaded + result.filesDownloaded + result.filesDeleted;
				if (result.errors.length === 0) {
					console.log(
						total === 0
							? 'Up to date.'
							: `Synced ${total} file(s): ${result.filesUploaded} uploaded, ${result.filesDownloaded} downloaded, ${result.filesDeleted} deleted.`,
					);
				}
				if (result.conflicts.length > 0) {
					console.error(`${result.conflicts.length} unresolved conflict(s):`);
					for (const c of result.conflicts) {
						console.error(`  [${c.mode}] ${c.path}`);
					}
				}
			}
			if (result.errors.length > 0) process.exit(1);
			if (result.conflicts.length > 0) process.exit(2);
			return;
		}

		default:
			console.error(`Unknown command: ${command}\n`);
			console.error(USAGE);
			process.exit(1);
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
