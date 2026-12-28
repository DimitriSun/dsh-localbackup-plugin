# dsh-backup-plugin

**English** | [简体中文](README.zh.md)

Lightweight incremental local backup plugin for **DeepSeek Harness (DSH 0.4+)**.

Designed for disaster recovery rather than import/export — if an upgrade, Node.js change, or crash breaks your DSH home, any human or AI assistant (such as Gemini) can browse a snapshot directory, read `RESTORE_GUIDE.md`, and restore your conversations immediately.

## Highlights (v0.3.0)

- **Incremental hardlink snapshot tree** (replaces full `.tar` archives):
  - Pure Node (`node:fs` + `node:zlib`), zero `bsdtar` dependency.
  - Snapshots live under `<backupsDir>/snapshots/<YYYYMMDD-HHmmss>/`. Unchanged files are hardlinked in milliseconds with 0 extra disk bytes on NTFS/APFS/ext4 (automatically falls back to copying on volumes without hardlink support), and every snapshot is a complete browsable directory tree.
- **Smart exclusions**:
  - Always skips rebuildable caches (`cache/`, including DSH 0.4's `cache/session-search` SQLite FTS index, `backup/`, `dsh-market/`, `profiles/*/.dsh-market/`, `storages/session_projcache/`, `logs/`, `*.tmp`, `*.lock`).
  - `attachments/` (images/screenshots) and `profiles/*/node_modules/` (profile manifests & configs are still preserved) are excluded by default and can be toggled on in **Settings → General → Data**.
- **Lossless single-frame zstd session repacking**:
  - DSH appends many small zstd frames across turns; this plugin losslessly repacks modified `sessions/**/*.zstd` into a single standard zstd frame via built-in `node:zlib` (default ON, ~50% smaller, 100% natively readable by DSH and standard zstd tools; falls back safely to raw copy on torn frames or older Node runtimes).
- **Self-describing restore guide**:
  - Every snapshot includes `RESTORE_GUIDE.md` and `.backup-manifest.json` recording DSH version, `workspace.json` schema version (v2/v3), exclusions, and copy-paste recovery steps for humans and AI tools.
- **Pre-upgrade milestone pinning**:
  - Automatically pins the last snapshot before a `workspace.json` schema change or DSH minor version bump so normal `keep` rotation never evicts your pre-upgrade safety net.

## Usage & Settings

- **Header button**: Click the backup icon in the session header; hover to view incremental bytes written, total snapshot size, and linked file count.
- **Settings → General → Data** (stored in `~/.dsh-backup.json`, applied immediately):
  - **Backup directory** (default `<DSH_HOME>-backups`; leave empty to reset)
  - **Snapshots to keep** (integer `1–999`, default `3`)
  - **Options**: lossless session zstd repack (default ON), include `attachments/` (default OFF), include plugin `node_modules` (default OFF)

> Upgrading from v0.2.x: existing `.tar` archives are left untouched; new snapshots are stored under `<backupsDir>/snapshots/`.

## Install

Download and extract the release zip (`dsh-backup-plugin-v0.3.0.zip`), then run:

```sh
npx @deepseek-ai/dsh plugin --profile web add ~\dsh-backup-plugin
```

Restart `dsh web` to activate. For the desktop app (separate `desktop` profile), fully quit the app first, then run with `--profile desktop`.

## Compatibility

v0.3.0 targets DSH 0.4+ (`>=0.4.0-0 <=0.5.5`) and drops 0.3.x compatibility:

```json
"peerDependencies": { "@deepseek-ai/dsh": ">=0.4.0-0 <=0.5.5" }
```

## Uninstall

```sh
npx @deepseek-ai/dsh plugin --profile web remove dsh-backup-plugin
```

See [docs/DETAILED.md](docs/DETAILED.md) for architecture details and self-tests.

## License

MIT License
