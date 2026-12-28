# S3 Sync

Minimal AWS S3 sync plugin for Obsidian with zero runtime dependencies. Requires Obsidian 1.15.1 or later.

- **AWS S3 only** — no R2, RustFS, WebDAV, Dropbox, OneDrive, or other providers
- **Sync only** — no snapshot backup system
- **No encryption layer** — plaintext objects in S3
- **Three-way reconciliation** — compares local vault, remote S3 state, and the last successful sync baseline stored in `.obsidian/plugins/s3-sync/journal.json`
- **Event-driven & mobile-friendly** — syncs after local edits (10s debounce), when returning to the app on desktop or iOS, and on a periodic fallback interval
- **Non-destructive conflicts** — leaves your local note in place (preserving wikilinks and open tabs) and saves the remote copy beside it as `REMOTE_<filename>`
- **Rename detection** — local renames use S3 `CopyObject` + conditional `DELETE` instead of re-uploading and do not trip the mass-modification guard
- **Unicode NFC normalization** — normalizes macOS/iOS NFD paths to canonical NFC across local, journal, and S3 keys
- **Protect-modify guard** — aborts sync when too large a share of already-synced files would change at once, until you confirm
- **Keychain credentials** — AWS keys live in Obsidian's Keychain on each device, never in `data.json`

## Quick start

1. Open **Settings → S3 Sync**.
2. Enter your **AWS region**, **bucket** (and optional **prefix**), **access key ID**, and **secret access key**.
3. Click **Test connection**, then **Save connection**.
4. Enable sync, **Auto-sync**, and optionally **Sync on startup**.
5. Review **Exclude patterns** if there are folders (such as `tmp/**`) you do not want to sync.

## Settings

| Setting | Description |
| :--- | :--- |
| **Region** | AWS region for the bucket, for example `eu-central-1`. |
| **Bucket** | Name of the S3 bucket that stores the synced vault. |
| **Prefix** | Optional folder prefix inside the bucket (empty syncs at bucket root). |
| **Access key ID** | AWS access key ID, stored in Obsidian's Keychain on this device. |
| **Secret access key** | AWS secret access key, stored in Obsidian's Keychain on this device. |
| **Test connection** | Verifies credentials and bucket access for the connection shown, saved or not. |
| **Save connection** | Applies the connection fields above. Sync keeps using the saved connection until you save, and leaving settings or **Discard** drops unsaved edits. |
| **Enable sync** | Master switch for bi-directional vault sync. |
| **Auto-sync** | Syncs automatically after edits (10s debounce), when returning to Obsidian, and on a periodic fallback interval. |
| **Sync interval** | Fallback interval for auto-sync: 1, 2, 5, 10, 15, or 30 minutes. |
| **Sync on startup** | Runs one sync after Obsidian finishes loading the vault. |
| **Abort if changed files exceed threshold** | Pauses sync when at least 5 already-synced files, and more than this share of them, would change. **Sync now** then offers to sync anyway. The first sync to a destination is exempt; use 100 to disable. |
| **Exclude patterns** | One glob pattern per line for files or folders that should never be synced. `*` stays within a folder and `**/` matches any depth, including the vault root. |
| **Sync hidden folders** | One glob per line opting dot-prefixed folders into sync, for example `.claude/**`. |
| **Reset sync journal** | Clears remembered baselines for the current destination so the next sync starts fresh. |

`.git`, `.trash`, and the Obsidian config folder (including this plugin's `data.json` and `journal.json`) are always excluded and can never be opted in.

### Hidden folders

Obsidian's vault index never surfaces dot-prefixed paths. **Sync hidden folders** opts specific ones in (e.g. `.claude/**`), transferring them through the vault adapter so they sync as plain S3 objects without appearing in Obsidian search or graph. Every pattern must start with a concrete dot-prefixed folder followed by at least one more segment (no bare `.claude`, wildcards at root, backslashes, or `.`/`..` segments). Remote deletions of hidden files always go to `.trash`, and nesting is capped at depth 16. This setting lives in `data.json` and must be configured per device.

## Conflict behavior

When both sides diverge in incompatible ways:

- **Both edited**: your local file stays untouched at its original path, and the remote copy is saved beside it as `REMOTE_<filename>`.
- **Edited locally, deleted remotely**: your local file stays untouched at its original path.
- **Deleted locally, edited remotely**: the remote copy is saved as `REMOTE_<filename>`.

If `REMOTE_<filename>` is already taken, the copy is named `REMOTE_2_<filename>` and so on.

Unresolved conflicts are listed at the top of **Settings → S3 Sync**, which the status bar (desktop), the ribbon icon, and the **Show conflicts** command open while conflicts exist. Resolve them individually (**Keep local** / **Keep remote**) or all at once after a confirmation. Deleting `REMOTE_<filename>` manually resolves a `both` conflict in favor of the local file unless the remote copy changed again in the meantime, in which case a fresh conflict is raised instead of overwriting the newer remote edit.

## Headless CLI (Linux / macOS)

For syncing a vault to a headless server (e.g. Ubuntu with cron or a systemd timer), `npm run build:cli` produces a single-file Node 22+ executable at `dist/s3-sync-cli.mjs` sharing the exact same sync core, `data.json`, and `journal.json`:

```bash
node dist/s3-sync-cli.mjs sync --vault ~/notes
node dist/s3-sync-cli.mjs test --vault ~/notes
node dist/s3-sync-cli.mjs conflicts --vault ~/notes
node dist/s3-sync-cli.mjs resolve remote --vault ~/notes
```

Settings are read from `<vault>/.obsidian/plugins/s3-sync/data.json`, and the destination can be overridden with `S3_SYNC_REGION`, `S3_SYNC_BUCKET`, and `S3_SYNC_PREFIX`. Credentials come only from `S3_SYNC_ACCESS_KEY_ID` and `S3_SYNC_SECRET_ACCESS_KEY` (ambient `AWS_*` shell variables are ignored). The CLI refuses directories without an `.obsidian` folder unless `--init` is passed, and aborts on symlinks rather than treating them as deleted. A lockfile at `.obsidian/plugins/s3-sync/sync.lock` prevents overlapping CLI runs. Pass `--force` to `sync` to exceed the changed-files threshold once. Exit codes: `0` clean sync, `2` unresolved conflicts, `1` error.

## Commands

- **Sync now**
- **Show conflicts**
- **Open settings**

## Development

```bash
npm install
npm run lint
npm test
npm run build
```

## BRAT releases

Release assets are the root-level `manifest.json`, `main.js`, and `styles.css`. `.github/workflows/release.yml` automates publishing:

1. Bump `manifest.json`, `package.json`, and `package-lock.json` to the version to ship.
2. Create and push a matching tag (e.g. `0.3.0` or `v0.3.0`).
3. The workflow lints, tests, builds, creates a GitHub release, and attaches `manifest.json`, `main.js`, and `styles.css`.

## Credits

This plugin is a stripped-down reinterpretation of [`ceilaolabs/obsidian-s3-sync-and-backup`](https://github.com/ceilaolabs/obsidian-s3-sync-and-backup). Credit for the original concept and several safety ideas (weak-ETag normalization, destination-fingerprint guard, destructive-plan block, and journal reset) goes to its authors.
