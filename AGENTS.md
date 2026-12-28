# Project guidance

This is a deliberately small reinterpretation of `ceilaolabs/obsidian-s3-sync-and-backup`. Keep the surface smaller than the reference project: AWS S3 sync only, as an Obsidian plugin and a headless CLI sharing one sync core, with no encryption, backups, provider matrix, migrations, or compatibility scaffolding unless a current requirement demands it.

Prefer deleting code over adding abstractions. Keep behavior explicit, port only upstream safety or correctness fixes that fit the current scope, and remove nearby technical debt when touching code. Tests and documentation should describe the current system rather than its history.

The latest reviewed upstream release is 5.1.3 (2026-12-12). This project already includes the relevant weak-ETag handling, destination fingerprint guard, destructive-deletion safeguard, stale-journal clearing, explicit journal reset, config-folder exclusion, Keychain credentials, and staged connection edits. RustFS and Backblaze B2 support, encryption, backups, store-compliance renames, and broader provider compatibility remain out of scope.
