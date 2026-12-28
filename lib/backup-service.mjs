// dsh-backup-plugin v0.3 — Incremental Hardlink Snapshot Service (pure Node).
//
// Design goals:
//   1. Disaster-recovery first: every snapshot under `<backupsDir>/snapshots/<ts>/`
//      is a complete, directly browsable directory tree containing a human + AI
//      (e.g. Gemini) readable `RESTORE_GUIDE.md` and `.backup-manifest.json`.
//   2. Smart exclusions: skips rebuildable DSH caches (`cache/`, `backup/`,
//      `dsh-market/`, `storages/session_projcache/`, etc.) and optionally skips
//      image-only `attachments/` and `profiles/*/node_modules/`.
//   3. Space efficiency without fragility:
//      - Unchanged files are hardlinked (`fs.link`) from the previous snapshot
//        on NTFS/APFS/ext4 (0 extra disk bytes, sub-millisecond). Automatically
//        falls back to copying if the target volume does not support hardlinks.
//      - Multi-frame `.zstd` session logs are losslessly repacked into a single
//        standard zstd frame (level 6) using Node's built-in `node:zlib` (~45-55%
//        smaller, 100% readable by DSH and standard zstd tools). Each session is
//        only repacked once when modified; subsequent snapshots hardlink it.
//   4. Zero external archive binaries (`bsdtar` removed): Node opens files with
//      permissive sharing on Windows and handles Unicode paths natively.
import { promises as fsp, existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

export const SNAPSHOTS_DIRNAME = "snapshots";
export const MANIFEST_FILENAME = ".backup-manifest.json";
export const RESTORE_GUIDE_FILENAME = "RESTORE_GUIDE.md";
export const MANIFEST_SCHEMA_VERSION = 1;
export const ZSTD_REPACK_LEVEL = 6;
const MAX_AUTO_PINNED = 5;
const WORKER_CONCURRENCY = 3;

const zstdCompressAsync = typeof zlib.zstdCompress === "function" ? promisify(zlib.zstdCompress) : null;
const zstdDecompressAsync = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : null;

export function hasNativeZstd() {
  return zstdCompressAsync !== null && zstdDecompressAsync !== null;
}

export class BackupError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "BackupError";
    this.code = code;
    this.details = details;
  }
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** Local-time stamp: YYYYMMDD-HHmmss */
export function stampOf(date = new Date()) {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

/** Snapshot directory name pattern: YYYYMMDD-HHmmss or YYYYMMDD-HHmmss-N */
export const SNAPSHOT_NAME_RE = /^\d{8}-\d{6}(?:-\d+)?$/;

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/** Always-excluded top-level directories under DSH home. */
const ALWAYS_EXCLUDED_TOP = new Set([
  "cache",       // DSH 0.4.0 XDG cache (e.g. 120+ MB session-search SQLite, attachment thumbs)
  "backup",      // DSH 0.4.0 harness-written migration backups (avoid recursive nesting)
  "dsh-market",  // Plugin market index cache (~20 MB JSON)
  "logs",        // Transient runtime logs
]);

/**
 * Decide whether a relative posix path (dir or file) under DSH home should be excluded.
 * @param {string} relPosix - forward-slash relative path without leading slash
 * @param {boolean} isDir
 * @param {{includeAttachments?: boolean, includeNodeModules?: boolean, extraExcludes?: string[]}} opts
 * @returns {string | null} exclusion reason key, or null to include
 */
export function exclusionReason(relPosix, isDir, opts = {}) {
  const parts = relPosix.split("/");
  const top = parts[0];

  if (ALWAYS_EXCLUDED_TOP.has(top)) return `builtin:${top}`;

  if (top === "attachments" && opts.includeAttachments !== true) {
    return "option:attachments";
  }

  // storages/session_projcache is a rebuildable projection cache
  if (top === "storages" && parts[1] === "session_projcache") {
    return "builtin:session_projcache";
  }

  // profiles/<profile>/.dsh-market is rebuildable market cache
  if (top === "profiles" && parts.length >= 3 && parts[2] === ".dsh-market") {
    return "builtin:profile-market-cache";
  }

  // profiles/<profile>/node_modules (plus top-level profiles/node_modules if ever non-link)
  if (top === "profiles" && opts.includeNodeModules !== true) {
    if (parts[1] === "node_modules" || (parts.length >= 3 && parts[2] === "node_modules")) {
      return "option:node_modules";
    }
  }

  // Skip transient temp/lock files
  if (!isDir) {
    const base = parts[parts.length - 1];
    if (base.endsWith(".tmp") || base.endsWith(".lock")) {
      return "builtin:transient";
    }
  }

  // Optional user-defined prefix exclusions from patch config
  if (Array.isArray(opts.extraExcludes)) {
    for (const raw of opts.extraExcludes) {
      if (typeof raw !== "string") continue;
      const clean = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!clean) continue;
      if (relPosix === clean || relPosix.startsWith(`${clean}/`)) {
        return `custom:${clean}`;
      }
    }
  }

  return null;
}

/** Whether a relative path is eligible for lossless single-frame zstd repacking. */
export function isRepackCandidate(relPosix, repackZstd) {
  if (!repackZstd || !hasNativeZstd()) return false;
  return relPosix.startsWith("sessions/") && relPosix.endsWith(".zstd");
}

async function isSymlinkDir(abs) {
  try {
    const st = await fsp.lstat(abs);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Recursively collect real, non-excluded files under `absRoot`.
 * Never descends into symlinks/junctions or excluded subtrees.
 * @param {string} absRoot
 * @param {{includeAttachments?: boolean, includeNodeModules?: boolean, extraExcludes?: string[]}} [opts]
 * @returns {Promise<{
 *   files: {rel: string, abs: string, size: number, mtimeMs: number}[],
 *   skippedLinks: number,
 *   excludedDirs: Record<string, number>,
 *   skipped: {path: string, reason: string, detail: string}[]
 * }>}
 */
export async function enumerateFiles(absRoot, opts = {}) {
  const files = [];
  let skippedLinks = 0;
  const excludedDirs = {};
  const skipped = [];

  const noteExcluded = (reason) => {
    excludedDirs[reason] = (excludedDirs[reason] || 0) + 1;
  };

  const walk = async (absDir, relDir) => {
    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if (relDir === "") {
        throw new BackupError("io", `cannot read directory ${absDir}: ${err.message}`);
      }
      skipped.push({ path: toPosix(relDir), reason: "unreadable-dir", detail: err.code ?? err.message });
      return;
    }

    for (const ent of entries) {
      const abs = path.join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;

      if (ent.isSymbolicLink()) {
        skippedLinks += 1;
        continue;
      }

      if (ent.isDirectory()) {
        if (await isSymlinkDir(abs)) {
          skippedLinks += 1;
          continue;
        }
        const ex = exclusionReason(rel, true, opts);
        if (ex !== null) {
          noteExcluded(ex);
          continue;
        }
        await walk(abs, rel);
        continue;
      }

      if (ent.isFile()) {
        const ex = exclusionReason(rel, false, opts);
        if (ex !== null) {
          noteExcluded(ex);
          continue;
        }
        try {
          const st = await fsp.stat(abs);
          if (st.isFile()) {
            files.push({ rel, abs, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
          }
        } catch (err) {
          skipped.push({ path: rel, reason: err.code === "ENOENT" ? "missing" : "stat-failed", detail: err.code ?? err.message });
        }
      }
    }
  };

  await walk(absRoot, "");
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skippedLinks, excludedDirs, skipped };
}

/** Read `storages/workspace.json` schema version if present (e.g. 2 or 3). */
export async function detectWorkspaceSchemaVersion(sourceDir) {
  try {
    const raw = await fsp.readFile(path.join(sourceDir, "storages", "workspace.json"), "utf8");
    const parsed = JSON.parse(raw);
    const v = parsed && parsed.unit && parsed.unit.version;
    return Number.isInteger(v) ? v : null;
  } catch {
    return null;
  }
}

/** Extract `major.minor` from a semver string such as `0.4.0-rc.1` -> `0.4`. */
export function minorOf(version) {
  if (typeof version !== "string") return null;
  const m = /^(\d+\.\d+)\./.exec(version.trim());
  return m ? m[1] : null;
}

/** Best-effort detection of the running `@deepseek-ai/dsh` version. */
export async function detectDshVersion() {
  if (typeof process.env.DSH_VERSION === "string" && process.env.DSH_VERSION.trim()) {
    return process.env.DSH_VERSION.trim();
  }
  const seeds = [];
  if (process.argv[1]) seeds.push(path.dirname(path.resolve(process.argv[1])));
  for (const seed of seeds) {
    let dir = seed;
    for (let i = 0; i < 8; i += 1) {
      const pkgPath = path.join(dir, "package.json");
      try {
        const pkg = JSON.parse(await fsp.readFile(pkgPath, "utf8"));
        if (pkg && pkg.name === "@deepseek-ai/dsh" && typeof pkg.version === "string") {
          return pkg.version;
        }
      } catch {
        /* keep walking up */
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function fmtSize(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * Generate a self-contained disaster recovery guide for both humans and AI assistants
 * (such as Gemini / Claude) inspecting the snapshot without the plugin installed.
 */
export function buildRestoreGuide(meta) {
  const lines = [
    "# DSH Local Backup Snapshot — Restore Guide",
    "",
    "This directory is a self-contained incremental snapshot of a DeepSeek Harness (`dsh`) home directory (`$DSH_HOME`, default `~/.dsh`).",
    "Unchanged files across snapshots share disk blocks via filesystem hardlinks — **always COPY files out of this snapshot rather than editing them in-place**, so older snapshots stay intact.",
    "",
    "## Snapshot Metadata",
    "",
    `- **Snapshot ID**: \`${meta.id}\``,
    `- **Created At**: \`${meta.createdAt}\``,
    `- **Source DSH Home**: \`${meta.sourceDir}\``,
    `- **DSH Version**: \`${meta.dshVersion ?? "unknown"}\``,
    `- **Workspace Schema Version**: \`${meta.workspaceSchemaVersion ?? "unknown"}\` *(note: DSH 0.4.0+ uses v3, incompatible with 0.3.x)*`,
    `- **Files Backed Up**: ${meta.stats.files} (${meta.stats.linkedCount} hardlinked, ${meta.stats.copiedCount} copied, ${meta.stats.repackedCount} zstd-repacked)`,
    `- **Logical Snapshot Size**: ${fmtSize(meta.stats.storedBytes)} (source was ${fmtSize(meta.stats.sourceBytes)}; this run wrote ${fmtSize(meta.stats.writtenBytes)} new bytes)`,
    `- **Options**: \`includeAttachments=${meta.options.includeAttachments}\`, \`includeNodeModules=${meta.options.includeNodeModules}\`, \`repackZstd=${meta.options.repackZstd}\``,
    "",
    "## Directory Layout",
    "",
    "- `sessions/<encoded-workspace>/<session-id>/session.v4.jsonl.zstd` — **Primary conversation history.** Standard Zstandard-compressed JSONL event stream (one JSON event per line). Losslessly repacked into a single zstd frame when `repackZstd=true`; 100% natively readable by DSH and standard `zstd` decoders.",
    "- `storages/workspace.json` — Workspace registry mapping workspace IDs & folder paths (and `schedule.json`, `cua_permissions_*.json`).",
    "- `profiles/<profile>/` — Profile manifests (`package.json`, `pnpm-lock.yaml`, `cordis.yml`, `cordis.patch.yml`).",
    "- `integrations/`, `llm-deepseek/`, `.credentials.yaml`, `.anonymous-user-id` — Provider settings, plugin integrations, and credentials.",
    meta.options.includeAttachments
      ? "- `attachments/` — Content-addressed (SHA-256) conversation attachments (included in this snapshot)."
      : "- `attachments/` — **Excluded by default** (images/screenshots only) to keep snapshots compact.",
    "- **Excluded rebuildable directories**: `cache/` (including `cache/session-search` SQLite FTS index), `backup/`, `dsh-market/`, `profiles/*/.dsh-market/`, `storages/session_projcache/`" +
      (meta.options.includeNodeModules ? "." : ", `profiles/*/node_modules/`."),
    "- `.backup-manifest.json` — Full machine-readable file index with original sizes, mtimes, and stored sizes.",
    "",
    "## Scenario 1: Full Environment Restore (Human or AI)",
    "",
    "1. Stop any running `dsh` process.",
    "2. (Recommended) Rename the broken `~/.dsh` to `~/.dsh.broken` as a safety net.",
    "3. Copy everything in this snapshot directory **except** `RESTORE_GUIDE.md` and `.backup-manifest.json` into `~/.dsh`.",
    "   - PowerShell example:",
    "     ```powershell",
    "     $snap = '<PATH_TO_THIS_SNAPSHOT>'",
    "     $dst  = Join-Path $env:USERPROFILE '.dsh'",
    "     New-Item -ItemType Directory -Force -Path $dst | Out-Null",
    "     Get-ChildItem -Force $snap | Where-Object { $_.Name -notin @('RESTORE_GUIDE.md', '.backup-manifest.json') } | Copy-Item -Destination $dst -Recurse -Force",
    "     ```",
    "4. Start DSH (`npx @deepseek-ai/dsh web` or Desktop app). `cache/` and `session-search` rebuild automatically. If third-party plugins were excluded (`node_modules`), reinstall them from `profiles/web/package.json` or via `npx @deepseek-ai/dsh plugin --profile web ...`.",
    "",
    "## Scenario 2: Selective Conversation Recovery / AI Reading",
    "",
    "If you only want to inspect or extract historical conversations (e.g. via Gemini or a script without starting DSH):",
    "",
    "1. List workspaces in `storages/workspace.json` or browse `sessions/<encoded-workspace>/`.",
    "2. Decompress any `session.v4.jsonl.zstd` with Node.js (>=22.15) or `zstd -d`:",
    "   ```js",
    "   import fs from 'node:fs';",
    "   import zlib from 'node:zlib';",
    "   const text = zlib.zstdDecompressSync(fs.readFileSync('session.v4.jsonl.zstd')).toString('utf8');",
    "   for (const line of text.split('\\n').filter(Boolean)) {",
    "     const ev = JSON.parse(line);",
    "     if (ev.type === 'user/message' || ev.type === 'assistant/message') console.log(ev.type, ev.data);",
    "   }",
    "   ```",
    "3. To restore a single conversation into a fresh DSH installation, copy its `<encoded-workspace>/<session-id>/` folder into `~/.dsh/sessions/` and ensure the workspace exists in DSH.",
    "",
  ];
  return lines.join("\n");
}

/** Errors from fs.link that mean the target volume/path cannot hardlink (fallback to copy). */
const HARDLINK_UNSUPPORTED_CODES = new Set(["EXDEV", "EPERM", "EACCES", "ENOTSUP", "ENOSYS", "EINVAL", "EMLINK", "EROFS"]);

/** Run async worker pool over `items` with bounded concurrency. */
async function runPool(items, concurrency, fn) {
  let cursor = 0;
  const workers = [];
  const count = Math.max(1, Math.min(concurrency, items.length));
  for (let w = 0; w < count; w += 1) {
    workers.push(
      (async () => {
        while (cursor < items.length) {
          const idx = cursor;
          cursor += 1;
          await fn(items[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(workers);
}

/**
 * Read a file with Node's permissive open and optionally repack multi-frame zstd
 * into a single compact standard zstd frame. Falls back to raw copy on any decode error.
 */
async function copyOrRepackFile(srcAbs, destAbs, wantRepack) {
  if (!wantRepack) {
    try {
      await fsp.copyFile(srcAbs, destAbs);
      const st = await fsp.stat(destAbs);
      return { storedSize: st.size, repacked: false, fallbackRaw: false };
    } catch (err) {
      // Fallback: some Windows locks allow readFile where CopyFileEx refuses.
      if (err && (err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES")) {
        const buf = await fsp.readFile(srcAbs);
        await fsp.writeFile(destAbs, buf);
        return { storedSize: buf.length, repacked: false, fallbackRaw: false };
      }
      throw err;
    }
  }

  const raw = await fsp.readFile(srcAbs);
  if (raw.length === 0) {
    await fsp.writeFile(destAbs, raw);
    return { storedSize: 0, repacked: false, fallbackRaw: false };
  }
  try {
    const decompressed = await zstdDecompressAsync(raw);
    const repacked = await zstdCompressAsync(decompressed, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_REPACK_LEVEL },
    });
    if (repacked.length < raw.length) {
      await fsp.writeFile(destAbs, repacked);
      return { storedSize: repacked.length, repacked: true, fallbackRaw: false };
    }
    await fsp.writeFile(destAbs, raw);
    return { storedSize: raw.length, repacked: false, fallbackRaw: false };
  } catch {
    // Torn live frame or non-zstd bytes: preserve raw bytes losslessly without failing backup.
    await fsp.writeFile(destAbs, raw);
    return { storedSize: raw.length, repacked: false, fallbackRaw: true };
  }
}

export class BackupService {
  /**
   * @param {object} o
   * @param {string} o.sourceDir
   * @param {string} o.backupsDir
   * @param {number} [o.keep=3]
   * @param {boolean} [o.includeAttachments=false]
   * @param {boolean} [o.includeNodeModules=false]
   * @param {boolean} [o.repackZstd=true]
   * @param {string[]} [o.extraExcludes=[]]
   * @param {number} [o.timeoutMs=180000]
   * @param {string | null} [o.dshVersion]
   */
  constructor({
    sourceDir,
    backupsDir,
    keep = 3,
    includeAttachments = false,
    includeNodeModules = false,
    repackZstd = true,
    extraExcludes = [],
    timeoutMs = 180_000,
    dshVersion = undefined,
  }) {
    this.sourceDir = path.resolve(sourceDir);
    this.backupsDir = path.resolve(backupsDir);
    this.keep = Math.max(1, Math.floor(Number(keep) || 3));
    this.includeAttachments = Boolean(includeAttachments);
    this.includeNodeModules = Boolean(includeNodeModules);
    this.repackZstd = repackZstd !== false;
    this.extraExcludes = Array.isArray(extraExcludes) ? extraExcludes.slice() : [];
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 180_000);
    this._explicitDshVersion = dshVersion;
    this.busy = false;
    this.aborted = false;
    this.lastRun = null;
    this.lastError = null;
    this.configWarning = null;
    this.recomputeWarning();
  }

  get snapshotsRoot() {
    return path.join(this.backupsDir, SNAPSHOTS_DIRNAME);
  }

  recomputeWarning() {
    this.configWarning = this.backupsNested()
      ? `backupsDir (${this.backupsDir}) is inside sourceDir (${this.sourceDir}) — snapshots would recurse into themselves`
      : null;
  }

  applyRuntime({ backupsDir, keep, includeAttachments, includeNodeModules, repackZstd } = {}) {
    if (typeof backupsDir === "string" && backupsDir.trim()) {
      this.backupsDir = path.resolve(backupsDir.trim());
    }
    if (Number.isInteger(keep)) {
      this.keep = Math.max(1, Math.min(999, keep));
    }
    if (typeof includeAttachments === "boolean") {
      this.includeAttachments = includeAttachments;
    }
    if (typeof includeNodeModules === "boolean") {
      this.includeNodeModules = includeNodeModules;
    }
    if (typeof repackZstd === "boolean") {
      this.repackZstd = repackZstd;
    }
    this.recomputeWarning();
  }

  backupsNested() {
    const rel = path.relative(this.sourceDir, this.backupsDir);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }

  dispose() {
    this.aborted = true;
  }

  /**
   * Read a snapshot manifest safely.
   * @param {string} snapshotDir
   * @returns {Promise<object | null>}
   */
  async _readManifest(snapshotDir) {
    try {
      const raw = await fsp.readFile(path.join(snapshotDir, MANIFEST_FILENAME), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* ignore */
    }
    return null;
  }

  /**
   * List stored snapshots under `<backupsDir>/snapshots/`, newest first.
   */
  async listBackups() {
    const root = this.snapshotsRoot;
    try {
      const entries = await fsp.readdir(root, { withFileTypes: true });
      const rows = [];
      for (const ent of entries) {
        if (!ent.isDirectory() || !SNAPSHOT_NAME_RE.test(ent.name)) continue;
        const dir = path.join(root, ent.name);
        try {
          const st = await fsp.stat(dir);
          const manifest = await this._readManifest(dir);
          rows.push({
            id: ent.name,
            file: ent.name, // alias kept for simple UI display
            dir,
            createdAt: (manifest && manifest.createdAt) || new Date(st.mtimeMs).toISOString(),
            mtime: manifest && manifest.createdAt ? Date.parse(manifest.createdAt) || st.mtimeMs : st.mtimeMs,
            storedBytes: manifest && manifest.stats ? manifest.stats.storedBytes : 0,
            writtenBytes: manifest && manifest.stats ? manifest.stats.writtenBytes : 0,
            sourceBytes: manifest && manifest.stats ? manifest.stats.sourceBytes : 0,
            files: manifest && manifest.stats ? manifest.stats.files : 0,
            linkedCount: manifest && manifest.stats ? manifest.stats.linkedCount : 0,
            copiedCount: manifest && manifest.stats ? manifest.stats.copiedCount : 0,
            repackedCount: manifest && manifest.stats ? manifest.stats.repackedCount : 0,
            repackedSavedBytes: manifest && manifest.stats ? manifest.stats.repackedSavedBytes : 0,
            dshVersion: manifest ? manifest.dshVersion ?? null : null,
            workspaceSchemaVersion: manifest ? manifest.workspaceSchemaVersion ?? null : null,
            pinned: Boolean(manifest && manifest.pinned),
            pinReason: manifest ? manifest.pinReason ?? null : null,
            hardlinkUsed: Boolean(manifest && manifest.hardlinkUsed),
          });
        } catch {
          /* skip unreadable */
        }
      }
      rows.sort((a, b) => b.mtime - a.mtime || (a.id < b.id ? 1 : -1));
      return rows;
    } catch {
      return [];
    }
  }

  /** Mark an existing snapshot's manifest as pinned (used before version transitions). */
  async _pinSnapshot(snapshotDir, reason) {
    const manifestPath = path.join(snapshotDir, MANIFEST_FILENAME);
    try {
      const manifest = await this._readManifest(snapshotDir);
      if (!manifest || manifest.pinned) return false;
      manifest.pinned = true;
      manifest.pinReason = reason;
      const tmp = `${manifestPath}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      await fsp.rename(tmp, manifestPath);
      return true;
    } catch {
      return false;
    }
  }

  /** One-shot incremental snapshot: enumerate -> link/copy/repack -> publish -> prune. */
  async run() {
    if (this.busy) throw new BackupError("busy", "a backup is already running");
    if (this.backupsNested()) {
      throw new BackupError("bad-request", this.configWarning);
    }
    this.busy = true;
    this.aborted = false;
    const started = Date.now();
    const deadline = started + this.timeoutMs;
    let tmpDir = null;

    const assertAlive = () => {
      if (this.aborted) throw new BackupError("aborted", "backup aborted");
      if (Date.now() > deadline) throw new BackupError("timeout", `backup exceeded ${this.timeoutMs} ms`);
    };

    try {
      if (!existsSync(this.sourceDir)) {
        throw new BackupError("source-missing", `source directory not found: ${this.sourceDir}`);
      }
      await fsp.mkdir(this.snapshotsRoot, { recursive: true });

      const opts = {
        includeAttachments: this.includeAttachments,
        includeNodeModules: this.includeNodeModules,
        repackZstd: this.repackZstd && hasNativeZstd(),
        extraExcludes: this.extraExcludes,
      };

      // 1. Load latest existing snapshot for hardlink deduplication & version comparison
      const existingBefore = await this.listBackups();
      const prevSnap = existingBefore[0] ?? null;
      const prevManifest = prevSnap ? await this._readManifest(prevSnap.dir) : null;
      const prevIndex = new Map();
      if (prevSnap && prevManifest && Array.isArray(prevManifest.entries)) {
        for (const row of prevManifest.entries) {
          if (row && typeof row.path === "string") prevIndex.set(row.path, row);
        }
      }

      // 2. Enumerate real included files + inspect DSH/workspace versions
      const [enumRes, dshVersion, workspaceSchemaVersion] = await Promise.all([
        enumerateFiles(this.sourceDir, opts),
        this._explicitDshVersion !== undefined ? Promise.resolve(this._explicitDshVersion) : detectDshVersion(),
        detectWorkspaceSchemaVersion(this.sourceDir),
      ]);
      assertAlive();

      // 3. Allocate unique snapshot id and temporary staging directory
      const base = stampOf();
      let snapId = base;
      let suffix = 2;
      while (existsSync(path.join(this.snapshotsRoot, snapId))) {
        snapId = `${base}-${suffix}`;
        suffix += 1;
      }
      const finalDir = path.join(this.snapshotsRoot, snapId);
      tmpDir = path.join(this.snapshotsRoot, `.tmp-${snapId}-${process.pid}`);
      await fsp.mkdir(tmpDir, { recursive: true });

      // 4. Populate snapshot tree: hardlink unchanged files, copy/repack changed files
      const createdDirs = new Set([tmpDir]);
      const ensureParentDir = async (destAbs) => {
        const dir = path.dirname(destAbs);
        if (createdDirs.has(dir)) return;
        await fsp.mkdir(dir, { recursive: true });
        createdDirs.add(dir);
      };

      let hardlinkAllowed = prevSnap !== null;
      let hardlinkFallbackReason = null;

      let sourceBytes = 0;
      let storedBytes = 0;
      let writtenBytes = 0;
      let reusedBytes = 0;
      let linkedCount = 0;
      let copiedCount = 0;
      let repackedCount = 0;
      let repackedSavedBytes = 0;
      let fallbackRawCount = 0;
      const skipped = enumRes.skipped.slice();
      const entries = [];

      await runPool(enumRes.files, WORKER_CONCURRENCY, async (file) => {
        assertAlive();
        const destAbs = path.join(tmpDir, file.rel);
        await ensureParentDir(destAbs);

        const wantRepack = isRepackCandidate(file.rel, opts.repackZstd);
        const prevRow = prevIndex.get(file.rel);

        // Try hardlink when source fingerprint and repack mode match the previous snapshot
        if (
          hardlinkAllowed &&
          prevSnap &&
          prevRow &&
          prevRow.srcSize === file.size &&
          Math.abs((prevRow.srcMtimeMs ?? -1) - file.mtimeMs) <= 2 &&
          Boolean(prevRow.repackMode ?? prevRow.repacked) === wantRepack
        ) {
          const prevFileAbs = path.join(prevSnap.dir, file.rel);
          try {
            await fsp.link(prevFileAbs, destAbs);
            const sBytes = typeof prevRow.storedSize === "number" ? prevRow.storedSize : file.size;
            sourceBytes += file.size;
            storedBytes += sBytes;
            reusedBytes += sBytes;
            linkedCount += 1;
            entries.push({
              path: file.rel,
              srcSize: file.size,
              srcMtimeMs: file.mtimeMs,
              storedSize: sBytes,
              repacked: Boolean(prevRow.repacked),
              repackMode: wantRepack,
            });
            return;
          } catch (err) {
            if (err && HARDLINK_UNSUPPORTED_CODES.has(err.code) && err.code !== "EMLINK") {
              hardlinkAllowed = false;
              hardlinkFallbackReason = err.code;
            }
            // Fall through to copy/repack (also handles ENOENT if prev file was removed or EMLINK)
          }
        }

        // Copy or losslessly repack
        try {
          const res = await copyOrRepackFile(file.abs, destAbs, wantRepack);
          sourceBytes += file.size;
          storedBytes += res.storedSize;
          writtenBytes += res.storedSize;
          if (res.repacked) {
            repackedCount += 1;
            repackedSavedBytes += Math.max(0, file.size - res.storedSize);
          } else {
            copiedCount += 1;
          }
          if (res.fallbackRaw) fallbackRawCount += 1;
          entries.push({
            path: file.rel,
            srcSize: file.size,
            srcMtimeMs: file.mtimeMs,
            storedSize: res.storedSize,
            repacked: res.repacked,
            repackMode: wantRepack,
          });
        } catch (err) {
          skipped.push({
            path: file.rel,
            reason: err && err.code === "ENOENT" ? "missing" : "copy-failed",
            detail: (err && err.code) || (err && err.message) || String(err),
          });
        }
      });

      assertAlive();
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      const createdAt = new Date().toISOString();
      const stats = {
        files: entries.length,
        sourceBytes,
        storedBytes,
        writtenBytes,
        reusedBytes,
        linkedCount,
        copiedCount,
        repackedCount,
        repackedSavedBytes,
        fallbackRawCount,
        skippedLinks: enumRes.skippedLinks,
        skippedCount: skipped.length,
        excludedDirs: enumRes.excludedDirs,
      };

      const manifest = {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        id: snapId,
        createdAt,
        sourceDir: this.sourceDir,
        dshVersion,
        workspaceSchemaVersion,
        pinned: false,
        pinReason: null,
        hardlinkUsed: linkedCount > 0,
        hardlinkFallbackReason,
        options: {
          includeAttachments: opts.includeAttachments,
          includeNodeModules: opts.includeNodeModules,
          repackZstd: opts.repackZstd,
        },
        stats,
        skipped: skipped.slice(0, 50),
        entries,
      };

      // 5. Write RESTORE_GUIDE.md and .backup-manifest.json into snapshot root
      await fsp.writeFile(path.join(tmpDir, RESTORE_GUIDE_FILENAME), buildRestoreGuide(manifest), "utf8");
      await fsp.writeFile(path.join(tmpDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2) + "\n", "utf8");

      // 6. Atomic publish
      try {
        await fsp.rename(tmpDir, finalDir);
        tmpDir = null;
      } catch (err) {
        throw new BackupError("io", `publish snapshot failed: ${err.message}`);
      }

      // 7. Auto-pin previous snapshot if workspace schema or DSH minor version just changed
      let pinnedPrevious = null;
      if (prevSnap && prevManifest) {
        const schemaChanged =
          workspaceSchemaVersion !== null &&
          prevManifest.workspaceSchemaVersion !== null &&
          workspaceSchemaVersion !== prevManifest.workspaceSchemaVersion;
        const minorChanged =
          minorOf(dshVersion) !== null &&
          minorOf(prevManifest.dshVersion) !== null &&
          minorOf(dshVersion) !== minorOf(prevManifest.dshVersion);
        if (schemaChanged || minorChanged) {
          const reason = schemaChanged
            ? `pre-workspace-v${workspaceSchemaVersion}`
            : `pre-dsh-${minorOf(dshVersion)}`;
          if (await this._pinSnapshot(prevSnap.dir, reason)) {
            pinnedPrevious = { id: prevSnap.id, reason };
          }
        }
      }

      // 8. Prune old snapshots (respecting pinned milestones, capped at MAX_AUTO_PINNED)
      const afterList = await this.listBackups();
      const unpinned = afterList.filter((r) => !r.pinned);
      const pinned = afterList.filter((r) => r.pinned);
      const toRemove = [...unpinned.slice(this.keep), ...pinned.slice(MAX_AUTO_PINNED)];
      const removed = [];
      const removedErrors = [];
      for (const row of toRemove) {
        try {
          await fsp.rm(row.dir, { recursive: true, force: true });
          removed.push(row.id);
        } catch (err) {
          removedErrors.push({ id: row.id, message: err.message });
        }
      }
      const removedSet = new Set(removed);
      const kept = afterList.filter((r) => !removedSet.has(r.id)).map((r) => r.id);

      const result = {
        ok: true,
        id: snapId,
        file: snapId,
        bytes: storedBytes,
        writtenBytes,
        sourceBytes,
        reusedBytes,
        repackedSavedBytes,
        finishedAt: createdAt,
        elapsedMs: Date.now() - started,
        entries: entries.length,
        linkedCount,
        copiedCount,
        repackedCount,
        fallbackRawCount,
        skippedLinks: enumRes.skippedLinks,
        skipped: skipped.slice(0, 50),
        skippedCount: skipped.length,
        excludedDirs: enumRes.excludedDirs,
        hardlinkUsed: linkedCount > 0,
        hardlinkFallbackReason,
        dshVersion,
        workspaceSchemaVersion,
        pinnedPrevious,
        kept,
        removed,
        removedErrors,
      };

      this.lastRun = result;
      this.lastError = null;
      const notes = [
        `${linkedCount} linked`,
        `${copiedCount} copied`,
      ];
      if (repackedCount > 0) notes.push(`${repackedCount} repacked (-${fmtSize(repackedSavedBytes)})`);
      if (skipped.length > 0) notes.push(`${skipped.length} skipped`);
      if (pinnedPrevious) notes.push(`pinned ${pinnedPrevious.id} (${pinnedPrevious.reason})`);
      console.log(
        `[dsh-backup] snapshot ${snapId}: wrote ${fmtSize(writtenBytes)} / total ${fmtSize(storedBytes)}` +
          ` (${entries.length} files, ${result.elapsedMs} ms — ${notes.join(", ")})`,
      );
      for (const row of skipped.slice(0, 10)) {
        console.warn(`[dsh-backup] skipped ${row.path} (${row.reason}${row.detail ? `: ${row.detail}` : ""})`);
      }

      this.busy = false;
      return result;
    } catch (err) {
      this.busy = false;
      this.lastError = { message: err && err.message ? err.message : String(err), at: new Date().toISOString() };
      if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      if (err instanceof BackupError) throw err;
      throw new BackupError("io", `backup failed: ${err.message}`);
    } finally {
      if (tmpDir && existsSync(tmpDir)) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
