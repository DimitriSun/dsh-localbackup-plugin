// Standalone core self-test for dsh-backup-plugin v0.3 BackupService.
// Covers:
//  1) Junction/symlink skipping + smart default exclusions (cache, backup, dsh-market, attachments, node_modules)
//  2) Toggleable inclusions (includeAttachments, includeNodeModules)
//  3) Incremental NTFS hardlink deduplication (same inode, 0 extra bytes for unchanged files)
//  4) Modifying one file copies only that file while linking the rest
//  5) Pruning keeps `keep` unpinned snapshots without corrupting hardlinked files in surviving snapshots
//  6) Version milestone auto-pinning when workspace.json schema or DSH minor version changes
//  7) RESTORE_GUIDE.md and .backup-manifest.json generation + busy lock
// Run: node test/core.test.mjs
import { spawnSync } from "node:child_process";
import { promises as fsp, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BackupService,
  MANIFEST_FILENAME,
  RESTORE_GUIDE_FILENAME,
  SNAPSHOTS_DIRNAME,
  enumerateFiles,
} from "../lib/backup-service.mjs";

const root = path.join(os.tmpdir(), `dsh-backup-core-test-${process.pid}`);
const src = path.join(root, "src");
const ext = path.join(root, "external-target");
const bkp = path.join(root, "backups");

let failures = 0;
function check(name, cond, extra) {
  const ok = Boolean(cond);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && extra !== undefined ? "  -> " + extra : ""}`);
  if (!ok) failures += 1;
}

async function mkfile(p, content = "x") {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, content);
}

try {
  // Core user files (must be included)
  await mkfile(path.join(src, ".credentials.yaml"), "token: secret\n");
  await mkfile(path.join(src, "sessions", "ws1", "s1", "session.v4.jsonl"), '{"type":"user/message"}\n');
  await mkfile(path.join(src, "storages", "workspace.json"), JSON.stringify({ unit: { name: "workspace", version: 2 } }));
  await mkfile(path.join(src, "profiles", "web", "package.json"), '{"name":"dsh-profile-web"}\n');
  await mkfile(path.join(src, "profiles", "web", "cordis.patch.yml"), "- id: demo\n");

  // Always-excluded rebuildable caches / transient files
  await mkfile(path.join(src, "cache", "session-search", "fts.sqlite"), "huge-fts-index");
  await mkfile(path.join(src, "backup", "old-migration.tar"), "harness-backup");
  await mkfile(path.join(src, "dsh-market", "index.json"), "market-cache");
  await mkfile(path.join(src, "profiles", "web", ".dsh-market", "cache.json"), "profile-market");
  await mkfile(path.join(src, "storages", "session_projcache", "p1.bin"), "proj-cache");
  await mkfile(path.join(src, "sessions", "ws1", "pending.tmp"), "temp");

  // Optional directories (excluded by default)
  await mkfile(path.join(src, "attachments", "abcdef1234"), Buffer.alloc(4096, 1));
  await mkfile(path.join(src, "profiles", "web", "node_modules", "pkg", "index.js"), "module.exports={};");

  // External folder pointed to by a Windows junction (must NEVER be followed)
  await mkfile(path.join(ext, "marker-outside.txt"), "outside-content\n");
  if (process.platform === "win32") {
    const linkAbs = path.join(src, "profiles", "node_modules");
    const jr = spawnSync("cmd", ["/c", "mklink", "/J", linkAbs, ext], { encoding: "utf8" });
    check("junction created", jr.status === 0, jr.stderr || jr.stdout);
  }

  // 1. Default enumeration
  const eDefault = await enumerateFiles(src);
  const relsDefault = eDefault.files.map((f) => f.rel);
  check("default enum includes 5 core files", relsDefault.length === 5, JSON.stringify(relsDefault));
  check("cache excluded", !relsDefault.some((r) => r.startsWith("cache/")));
  check("backup excluded", !relsDefault.some((r) => r.startsWith("backup/")));
  check("dsh-market excluded", !relsDefault.some((r) => r.startsWith("dsh-market/")));
  check("session_projcache excluded", !relsDefault.some((r) => r.includes("session_projcache")));
  check("attachments excluded by default", !relsDefault.some((r) => r.startsWith("attachments/")));
  check("profile node_modules excluded by default", !relsDefault.some((r) => r.includes("node_modules")));
  check("transient .tmp excluded", !relsDefault.some((r) => r.endsWith(".tmp")));
  if (process.platform === "win32") {
    check("junction skipped", eDefault.skippedLinks >= 1, String(eDefault.skippedLinks));
  }

  // 2. Enumeration with attachments + node_modules enabled
  const eAll = await enumerateFiles(src, { includeAttachments: true, includeNodeModules: true });
  const relsAll = eAll.files.map((f) => f.rel);
  check("attachments included when enabled", relsAll.includes("attachments/abcdef1234"), JSON.stringify(relsAll));
  check(
    "profile node_modules included when enabled (but junction still skipped)",
    relsAll.includes("profiles/web/node_modules/pkg/index.js") && !relsAll.some((r) => r.includes("marker-outside")),
    JSON.stringify(relsAll),
  );

  // 3. First baseline snapshot
  const svc = new BackupService({ sourceDir: src, backupsDir: bkp, keep: 3, dshVersion: "0.4.0-rc.1" });
  const r1 = await svc.run();
  check("run 1 ok", r1.ok === true && r1.entries === 5, JSON.stringify(r1));
  check("run 1 wrote all 5 files (0 linked)", r1.copiedCount === 5 && r1.linkedCount === 0, JSON.stringify(r1));
  const snap1Dir = path.join(bkp, SNAPSHOTS_DIRNAME, r1.id);
  check("RESTORE_GUIDE.md exists", existsSync(path.join(snap1Dir, RESTORE_GUIDE_FILENAME)));
  check(".backup-manifest.json exists", existsSync(path.join(snap1Dir, MANIFEST_FILENAME)));
  const guide = await fsp.readFile(path.join(snap1Dir, RESTORE_GUIDE_FILENAME), "utf8");
  check("RESTORE_GUIDE mentions DSH version & schema", guide.includes("0.4.0-rc.1") && guide.includes("`2`"));

  // 4. Second snapshot with NO changes -> all 5 files hardlinked!
  const r2 = await svc.run();
  check("run 2 ok", r2.ok === true && r2.entries === 5, JSON.stringify(r2));
  check("run 2 hardlinks all 5 files", r2.linkedCount === 5 && r2.copiedCount === 0 && r2.writtenBytes === 0, JSON.stringify(r2));
  const snap2Dir = path.join(bkp, SNAPSHOTS_DIRNAME, r2.id);
  const st1 = await fsp.stat(path.join(snap1Dir, ".credentials.yaml"), { bigint: true });
  const st2 = await fsp.stat(path.join(snap2Dir, ".credentials.yaml"), { bigint: true });
  check("hardlinked file shares inode (same file on disk)", st1.ino === st2.ino, `${st1.ino} vs ${st2.ino}`);

  // 5. Modify 1 file -> 4 linked + 1 copied
  await mkfile(path.join(src, "sessions", "ws1", "s1", "session.v4.jsonl"), '{"type":"user/message"}\n{"type":"assistant/message"}\n');
  const r3 = await svc.run();
  check("run 3 links 4 unchanged and copies 1 changed", r3.linkedCount === 4 && r3.copiedCount === 1, JSON.stringify(r3));

  // 6. Run 4th snapshot -> keep=3 prunes snap1, snap2/3/4 remain intact
  const r4 = await svc.run();
  const kept4 = await svc.listBackups();
  check("prune keeps 3 unpinned snapshots", kept4.length === 3, JSON.stringify(kept4.map((k) => k.id)));
  check("run 4 removed snap1", r4.removed.length === 1 && r4.removed[0] === r1.id, JSON.stringify(r4.removed));
  const surviving = await fsp.readFile(path.join(bkp, SNAPSHOTS_DIRNAME, r4.id, ".credentials.yaml"), "utf8");
  check("hardlinked file survives pruning of original snapshot", surviving === "token: secret\n");

  // 7. Workspace schema upgrade v2 -> v3 auto-pins the previous snapshot (r4)
  await mkfile(path.join(src, "storages", "workspace.json"), JSON.stringify({ unit: { name: "workspace", version: 3 } }));
  const r5 = await svc.run();
  check("schema upgrade pins previous snapshot", r5.pinnedPrevious && r5.pinnedPrevious.id === r4.id, JSON.stringify(r5.pinnedPrevious));

  // Run 3 more v3 snapshots with keep=2 -> pinned v2 snapshot (r4) must STILL be retained!
  svc.applyRuntime({ keep: 2 });
  await svc.run();
  await svc.run();
  const afterPinPrune = await svc.listBackups();
  check(
    "pinned pre-upgrade snapshot survives keep=2 pruning",
    afterPinPrune.some((s) => s.id === r4.id && s.pinned === true),
    JSON.stringify(afterPinPrune.map((s) => ({ id: s.id, pinned: s.pinned }))),
  );
  check(
    "unpinned count capped at keep=2",
    afterPinPrune.filter((s) => !s.pinned).length === 2,
    JSON.stringify(afterPinPrune.map((s) => ({ id: s.id, pinned: s.pinned }))),
  );

  // 8. Busy lock
  svc.busy = true;
  let busyErr = null;
  try {
    await svc.run();
  } catch (err) {
    busyErr = err;
  }
  svc.busy = false;
  check("busy lock throws code=busy", busyErr && busyErr.code === "busy", busyErr && busyErr.message);
} finally {
  await fsp.rm(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
