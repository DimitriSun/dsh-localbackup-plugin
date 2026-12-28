// Snapshot robustness, zstd lossless repacking, Windows locked-file handling,
// Unicode paths, and client module smoke tests for dsh-backup-plugin v0.3.
// Run: node test/snapshot.test.mjs
import { spawn, spawnSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { BackupService, SNAPSHOTS_DIRNAME, hasNativeZstd } from "../lib/backup-service.mjs";

const root = path.join(os.tmpdir(), `dsh-backup-snap-test-${process.pid}`);
const src = path.join(root, "src");
const bkp = path.join(root, "backups");
const CJK_FILE = "中文对话_记录_测试.txt";
const CJK_DIR = "目录_中文";

let failures = 0;
function check(name, cond, extra) {
  const ok = Boolean(cond);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && extra !== undefined ? `  -> ${extra}` : ""}`);
  if (!ok) failures += 1;
}

async function mkfile(p, content = "x") {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, content);
}

/** Hold one file open with write access and read-only sharing, like SQLite does on Windows. */
function lockFile(target, seconds) {
  const script = [
    "$ErrorActionPreference='Stop'",
    `$h=[System.IO.File]::Open('${target.replace(/'/g, "''")}','Open','ReadWrite','Read')`,
    `Start-Sleep -Seconds ${seconds}`,
    "$h.Close()",
  ].join("; ");
  const exe =
    spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], {
      encoding: "utf8",
    }).status === 0
      ? "powershell.exe"
      : "pwsh";
  return spawn(exe, ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true });
}

try {
  await fsp.mkdir(root, { recursive: true });

  // 1. Build a multi-frame .jsonl.zstd session (simulating DSH append-per-turn fragmentation)
  const repeatedHeader = JSON.stringify({
    type: "request/header",
    tools: Array.from({ length: 12 }, (_, i) => ({
      name: `tool_${i}`,
      description: "Shared repetitive schema description across turns in DeepSeek Harness sessions.",
    })),
  });
  const frames = [];
  const rawLines = [];
  for (let i = 0; i < 40; i += 1) {
    const line =
      i % 5 === 0
        ? `${repeatedHeader}\n`
        : `${JSON.stringify({ type: "assistant/message", seq: i, text: `Turn ${i}: ` + "hello world ".repeat(20) })}\n`;
    rawLines.push(line);
    if (hasNativeZstd()) {
      frames.push(zlib.zstdCompressSync(Buffer.from(line, "utf8")));
    }
  }
  const fullJsonl = rawLines.join("");
  const fragmentedZstd = hasNativeZstd() ? Buffer.concat(frames) : Buffer.from(fullJsonl, "utf8");
  const sessionRel = "sessions/ws-demo/sess-1/session.v4.jsonl.zstd";
  await mkfile(path.join(src, sessionRel), fragmentedZstd);

  // 2. Corrupt/torn .zstd file (must fall back cleanly to raw copy, never fail backup)
  const tornRel = "sessions/ws-demo/sess-torn/session.v4.jsonl.zstd";
  const tornBytes = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02, 0x03]);
  await mkfile(path.join(src, tornRel), tornBytes);

  // 3. Unicode / CJK paths + locked SQLite under integrations/
  await mkfile(path.join(src, CJK_DIR, CJK_FILE), "你好，DSH 备份！\n");
  const sqliteRel = "integrations/dsh-im/group-history.sqlite";
  await mkfile(path.join(src, sqliteRel), "sqlite-header-bytes\n".repeat(40));

  const svc = new BackupService({
    sourceDir: src,
    backupsDir: bkp,
    keep: 3,
    repackZstd: true,
    timeoutMs: 60_000,
  });

  // Run 1: baseline with zstd repack + Unicode + torn fallback
  const r1 = await svc.run();
  check("run 1 ok", r1.ok === true && r1.entries === 4, JSON.stringify(r1));
  const snap1 = path.join(bkp, SNAPSHOTS_DIRNAME, r1.id);

  const cjkOut = await fsp.readFile(path.join(snap1, CJK_DIR, CJK_FILE), "utf8");
  check("CJK filename and UTF-8 content preserved", cjkOut === "你好，DSH 备份！\n");

  const tornOut = await fsp.readFile(path.join(snap1, tornRel));
  check("torn .zstd preserved byte-for-byte via fallback", tornOut.equals(tornBytes));

  if (hasNativeZstd()) {
    check("multi-frame session repacked & shrank", r1.repackedCount === 1 && r1.repackedSavedBytes > 0, JSON.stringify(r1));
    check("torn session counted in fallbackRawCount", r1.fallbackRawCount === 1, JSON.stringify(r1));
    const repackedBuf = await fsp.readFile(path.join(snap1, sessionRel));
    check(
      "repacked .zstd strictly smaller than fragmented source",
      repackedBuf.length < fragmentedZstd.length,
      `${repackedBuf.length} vs ${fragmentedZstd.length}`,
    );
    const decoded = zlib.zstdDecompressSync(repackedBuf).toString("utf8");
    check("repacked .zstd decodes byte-for-byte identical to original JSONL", decoded === fullJsonl);
  } else {
    console.log("SKIP  native zstd repack assertions (Node < 22.15)");
  }

  // Run 2: unchanged -> ALL 4 files (including repacked session AND torn fallback!) must hardlink with 0 writes!
  const r2 = await svc.run();
  check(
    "run 2 hardlinks all 4 files (including repacked & torn zstd) with 0 writes",
    r2.linkedCount === 4 && r2.repackedCount === 0 && r2.copiedCount === 0 && r2.writtenBytes === 0,
    JSON.stringify(r2),
  );

  // Run 3: Windows locked SQLite file (modified while held open with FileShare.Read)
  if (process.platform === "win32") {
    const lockedPath = path.join(src, sqliteRel);
    await mkfile(lockedPath, "sqlite-updated-bytes\n".repeat(40));
    const holder = lockFile(lockedPath, 15);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    let r3;
    try {
      r3 = await svc.run();
    } finally {
      holder.kill();
    }
    check("locked SQLite does not fail snapshot", r3.ok === true && r3.skippedCount === 0, JSON.stringify(r3));
    const copiedSqlite = await fsp.readFile(path.join(bkp, SNAPSHOTS_DIRNAME, r3.id, sqliteRel), "utf8");
    check("locked SQLite content captured", copiedSqlite.startsWith("sqlite-updated-bytes"));
  } else {
    console.log("SKIP  locked-member case (Windows only)");
  }

  // 4. Client bundle syntax & slot registration smoke test (DSH 0.4 DataGroup)
  const clientCode = await fsp.readFile(new URL("../lib/client.cjs", import.meta.url), "utf8");
  let loadedDef = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          loadedDef = def;
        },
      },
    },
    navigator: { language: "zh-CN" },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(clientCode, sandbox);
  check("client registers with __ModuleLoader__", loadedDef && loadedDef.id === "dsh-backup-plugin");
  const modExports = loadedDef.factory((spec) => {
    if (spec === "react") {
      return {
        createElement: () => null,
        useState: () => [null, () => {}],
        useEffect: () => {},
        useCallback: (fn) => fn,
        useRef: () => ({ current: null }),
      };
    }
    if (spec === "@deepseek-ai/dsh-client-ui-primitives") {
      return { Button: () => null, Input: () => null, Switch: () => null };
    }
    throw new Error(`unexpected require: ${spec}`);
  });
  const registeredSlots = [];
  let registeredLocale = null;
  modExports.apply({
    effect(fn) {
      fn();
    },
    locale: {
      register(ns, dicts) {
        registeredLocale = { ns, langs: Object.keys(dicts) };
        return () => {};
      },
    },
    slots: {
      inject(slotName, fn) {
        fn();
      },
      register(opts) {
        registeredSlots.push(`${opts.name}:${opts.id}`);
        return () => {};
      },
    },
  });
  check("client registers zh+en locale", registeredLocale && registeredLocale.ns === "dsh-backup" && registeredLocale.langs.length === 2);
  check(
    "client registers header action + 3 DSH 0.4 DataGroup settings rows",
    registeredSlots.includes("conversation.session.header.actions:dsh-backup") &&
      registeredSlots.includes("settings.general.group.data.item:dsh-backup.dir") &&
      registeredSlots.includes("settings.general.group.data.item:dsh-backup.keep") &&
      registeredSlots.includes("settings.general.group.data.item:dsh-backup.options"),
    JSON.stringify(registeredSlots),
  );
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
