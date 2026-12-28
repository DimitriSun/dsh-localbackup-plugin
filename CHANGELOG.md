# Changelog / 更新记录

English | [简体中文](#中文)

## v0.3.0 — 2026-12-28

**Redesigned for DSH 0.4+ with incremental hardlink snapshots, smart exclusions, and lossless zstd repacking.**

- **DSH 0.4+ support**: Updated `engines.dsh` and `@deepseek-ai/dsh` peer range to `>=0.4.0-0 <=0.5.5` (drops 0.3.x compatibility). Migrated settings UI into DSH 0.4's `settings.general.group.data.item` group using native `Switch`, `Input`, and `Button` primitives.
- **NTFS/POSIX hardlink snapshot tree**: Replaced full uncompressed `.tar` (`bsdtar`) with pure Node incremental snapshots under `<backupsDir>/snapshots/<YYYYMMDD-HHmmss>/`. Unchanged files hardlink in milliseconds with 0 extra disk bytes (automatically falls back to copying on volumes without hardlink support). Eliminates all `bsdtar` Windows locking / non-ASCII `-T` workarounds.
- **Smart exclusions**: Automatically excludes rebuildable directories (`cache/`, `backup/`, `dsh-market/`, `profiles/*/.dsh-market/`, `storages/session_projcache/`, `logs/`, `*.tmp`, `*.lock`). Adds UI switches (default OFF) for `attachments/` and `profiles/*/node_modules/`.
- **Lossless zstd session repacking**: Automatically merges fragmented multi-frame `sessions/**/*.zstd` into a compact single-frame standard `.zstd` via Node's built-in `node:zlib` (default ON; falls back safely to raw bytes on torn frames or older Node runtimes).
- **Disaster-recovery self-description & milestone pinning**: Every snapshot writes `RESTORE_GUIDE.md` (for humans & AI tools) and `.backup-manifest.json`, and automatically pins the last snapshot before a `workspace.json` schema or DSH minor version upgrade.

## v0.2.4 — 2026-12-15

**Widened the declared DSH range to 0.3.x.**

- `engines.dsh` and the `@deepseek-ai/dsh` peer range are now `>=0.1.5-rc.2 <0.4.0-0`. dsh 0.3.0-rc.2 was refused by the previous `<0.3.0-0` bound; the plugin code did not change.
- Every surface the plugin uses was checked against 0.3.0-rc.2 (0.2.2-rc.1 → 0.3.0-rc.2): both slots and their render sites, the module table (`react`, `@deepseek-ai/dsh-client-ui-primitives`), `Button`/`Input`, the six `--dsw-*` tokens, the `{name, Config, apply}` host entry, and the bundle patch.
- dsh now requires authentication on plugin routes by default. The page's own cookie satisfies it, so the plugin's routes keep working from the page.

## v0.2.3 — 2026-10-23

**Fixed: one unreadable member no longer fails the whole backup.**

- A member whose path contains non-ASCII characters (a Chinese file name, for example) could not be archived through bsdtar's `-T` list: bsdtar reads that list in the active ANSI code page, so it could not resolve the name and reported the parent directory as unvisitable. Those members now travel as command-line operands and are archived with their names intact.
- A member another process holds open — a plugin's live SQLite database, for example — was refused by bsdtar with "Permission denied" (on Windows a sharing violation, because bsdtar opens with read-only sharing). It is now copied through Node's permissive open and appended to the same archive, and reported as `liveCopies`.
- A member that disappears between listing and archiving is skipped and reported instead of failing the run; `File changed as we read it` is a warning, not a failure.
- The archive is now written in up to five passes, resolving each round's failures, and fails only when a round makes no progress.
- The run result reports `rounds`, `liveCopies`, `skipped`, `skippedCount` and `unstable`; `GET /dsh-backup/state` also reports `lastError`.
- Added `test/archive.test.mjs` covering the failure classification, the member split, and both real-world cases.

## v0.2.2 — 2026-09-30

**Declared the supported DSH versions.**

- `peerDependencies` on `@deepseek-ai/dsh` (`>=0.1.5-rc.2 <0.3.0-0`) and the same range under `engines.dsh`, so dsh 0.2.0 and later refuse the plugin instead of activating it against a harness it was not built for. The `<0.3.0-0` upper bound is deliberate: dsh matches ranges with prereleases included, so `<0.3.0` would still admit `0.3.0-rc.1`.

## v0.2.1 — 2026-09-10

**Client robustness against shell boot and HMR aborts.**

- Every request uses a manual `AbortController` with bounded retry; HTTP errors are never retried.
- The long-running backup is confirmed by polling `/dsh-backup/state` instead of trusting a single POST, with a 30-minute budget.

## v0.2.0 — 2026-09-08

**Frontend settings.**

- Backup directory and retained-version count are editable in **dsh Settings → General**; overrides live in `~/.dsh-backup.json`.
- Header **Backup** action from v0.1, settings rows in native chrome.

---

## 中文

## v0.3.0 — 2026-12-28

**面向 DSH 0.4+ 重构：NTFS 硬链接增量快照 + 智能排除 + 会话 zstd 无损紧凑重组。**

- **适配 DSH 0.4+**：将 `engines.dsh` 与 `@deepseek-ai/dsh` peer 范围更新为 `>=0.4.0-0 <=0.5.5`（不再兼容 0.3.x）。设置项迁入 DSH 0.4 原生 `settings.general.group.data.item`（设置 → 通用 → 数据）分组，并使用原生 `Switch`、`Input`、`Button` 组件。
- **硬链接增量快照树**：移除 `bsdtar` 全量 `.tar` 打包，改为纯 Node 写入 `<backupsDir>/snapshots/<YYYYMMDD-HHmmss>/`。未变文件通过硬链接 0 字节复用（不支持硬链接的卷自动降级为复制），并同步消除了 `bsdtar` 的中文 `-T` 编码与共享锁多轮重试问题。
- **智能排除与按需开关**：默认排除可重建缓存（`cache/`、`backup/`、`dsh-market/`、`profiles/*/.dsh-market/`、`storages/session_projcache/`、`logs/` 及 `*.tmp`/`*.lock`）；新增 `attachments/`（图片附件）和 `profiles/*/node_modules/`（插件依赖）两个前端开关（默认关闭）。
- **会话 `.zstd` 无损单帧重组**：利用 Node 内置 `node:zlib` 将 DSH 追加写入产生的碎片帧无损合并为单帧标准 `.zstd`（默认开启，实测约减半，坏帧或旧 Node 自动回退原样拷贝）。
- **AI / 灾难恢复指引与版本里程碑保护**：每份快照自动生成 `RESTORE_GUIDE.md` 与 `.backup-manifest.json`；检测到 `workspace.json` schema 或 DSH 次版本变化时自动固定（`pinned`）升级前最后一份快照，防止被日常轮转淘汰。

## v0.2.4 — 2026-12-15

**把声明的 DSH 版本范围放宽到 0.3.x。**

- `engines.dsh` 和 `@deepseek-ai/dsh` peer 范围改为 `>=0.1.5-rc.2 <0.4.0-0`。dsh 0.3.0-rc.2 被旧的 `<0.3.0-0` 挡住无法加载；插件代码没有改动。
- 0.2.2-rc.1 → 0.3.0-rc.2 之间逐项核对过插件用到的接口：两个 slot 及渲染点、模块表（`react`、`@deepseek-ai/dsh-client-ui-primitives`）、`Button`/`Input`、6 个 `--dsw-*` token、`{name, Config, apply}` 宿主入口、bundle patch，全部仍在。
- dsh 现在默认要求插件路由认证；页面自己的 Cookie 能满足，所以页面里的插件路由照常可用。

## v0.2.3 — 2026-10-23

**修复：单个文件读不到不再让整次备份失败。**

- 路径里带非 ASCII 字符（比如中文文件名）的成员，之前没法通过 bsdtar 的 `-T` 清单归档：bsdtar 按当前 ANSI 代码页读清单，解析不到名字，就把它所在的目录报成「无法访问」。现在这类成员改走命令行参数，文件名原样归档。
- 被别的进程占着的成员（比如插件正在用的 SQLite 数据库），之前被 bsdtar 拒绝并报 "Permission denied"（Windows 上的共享冲突：bsdtar 打开文件时只声明共享读）。现在会先用 Node 的宽松打开方式复制一份，再追加进同一个包，并在结果里记为 `liveCopies`。
- 列清单之后消失的成员会被跳过并记录，不再让整次备份失败；`File changed as we read it` 只当警告。
- 归档最多分五轮完成，每轮处理上一轮失败的成员；只有某一轮毫无进展才真正报错。
- 结果新增 `rounds`、`liveCopies`、`skipped`、`skippedCount`、`unstable`；`GET /dsh-backup/state` 新增 `lastError`。
- 新增 `test/archive.test.mjs`，覆盖失败分类、成员拆分以及上面两种真实场景。

## v0.2.2 — 2026-09-30

**声明支持的 DSH 版本。**

- 在 `peerDependencies` 与 `engines.dsh` 里声明 `>=0.1.5-rc.2 <0.3.0-0`：dsh 0.2.0 起会直接拒绝加载不匹配的插件，而不是让它跑在不认识的 harness 上。上界写 `<0.3.0-0` 而不是 `<0.3.0` 是故意的：dsh 匹配范围时把预发布版也算在内，`<0.3.0` 会连 `0.3.0-rc.1` 一起放进来。

## v0.2.1 — 2026-09-10

**针对 shell 启动与 HMR 中断的客户端加固。**

- 所有请求都用手动 `AbortController` + 有界重试；HTTP 错误绝不重试。
- 长时间的备份改成轮询 `/dsh-backup/state` 确认完成，不再依赖单次 POST，预算 30 分钟。

## v0.2.0 — 2026-09-08

**前端设置。**

- 备份目录与保留份数在 **dsh 设置 → 通用** 里改，覆盖值存在 `~/.dsh-backup.json`。
- 顶部「备份」按钮沿用 v0.1 方案，设置行用原生外观。
