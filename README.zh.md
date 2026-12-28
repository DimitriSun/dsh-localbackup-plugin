# dsh-backup-plugin

[English](README.md) | **简体中文**

面向 **DSH 0.4+** 的轻量增量本地备份插件。

它的设计目的不是做导入导出，而是在 DSH 升级翻车、调整 Node.js 或本地数据损坏时，**随时能让人类或外部 AI（如 Gemini）直接看懂备份目录结构，把历史对话和配置稳妥恢复回环境**。

## v0.3.0 核心特性

- **NTFS / POSIX 硬链接增量快照树**（告别暴力全量 `.tar`）：
  - 纯 Node（`node:fs` + `node:zlib`）实现，不再依赖 `bsdtar`（一并消除了 Windows 共享锁冲突与中文路径编码问题）。
  - 快照存放在 `<backupsDir>/snapshots/<YYYYMMDD-HHmmss>/`，未改动文件通过硬链接 0 字节秒级复用（不支持硬链接的磁盘自动降级为拷贝），保留多份几乎不翻倍占空间；每份快照本身就是完整可读的 `~/.dsh` 目录树。
- **智能排除可重建大户**：
  - 默认排除 `cache/`（含 0.4.0 新增的 120+ MB `session-search` SQLite 全文索引）、`backup/`、`dsh-market/`、`profiles/*/.dsh-market/`、`storages/session_projcache/`、`logs/` 及 `*.tmp`/`*.lock`。
  - 默认排除纯图片附件 `attachments/` 与插件依赖 `profiles/*/node_modules/`（仍完整保留 `package.json` / `pnpm-lock.yaml` / `cordis*.yml`），两者均可在设置页按需一键打开。
- **会话 `.zstd` 无损单帧重组**：
  - DSH 运行时按轮次追加会产生数万个碎片 zstd 帧，导致单个会话文件虚胖。
  - 插件使用 Node 内置 `node:zlib` 自动将变动过的 `sessions/**/*.zstd` 无损重组为标准单帧 `.zstd`（默认开启，实测体积直接减半，100% 原生兼容 DSH 与标准 zstd 工具；遇异常/半帧自动回退原样拷贝）。
- **AI / 人类灾难恢复自描述**：
  - 每份快照根目录自动生成 `RESTORE_GUIDE.md` 与 `.backup-manifest.json`，清晰记录 DSH 版本、`workspace.json` schema 版本（v2/v3）、排除清单以及一步步人工 / AI 恢复与会话提取命令。
- **版本升级里程碑保护**：
  - 检测到 `workspace.json` schema 版本或 DSH 次版本号变化时，自动将升级前最后一份快照标记为 `pinned`（不参与 `keep` 轮转淘汰）。

## 配置与使用

- **一键增量备份**：会话页顶部操作栏点击备份图标；悬停可查看最新快照的增量写入量、总体积与复用文件数。
- **设置入口**：左下角 **设置 → 通用 → 数据**（配置存于 `~/.dsh-backup.json`，保存即生效）：
  - **备份保存目录**：默认 `<DSH_HOME>-backups`（留空恢复默认；禁止设在 `.dsh` 内部）
  - **保留快照份数**：1–999 的整数，默认 `3`
  - **内容选项开关**：会话无损紧凑重组（默认开）、包含图片附件 `attachments/`（默认关）、包含插件依赖 `node_modules`（默认关）

> 从 v0.2.x 升级说明：原有旧 `.tar` 备份文件不会被修改或删除，新版快照统一存放在备份目录下的 `snapshots/` 子目录中。

## 安装方式

下载 Release 压缩包（`dsh-backup-plugin-v0.3.0.zip`）解压到任意目录，然后执行：

```sh
npx @deepseek-ai/dsh plugin --profile web add ~\dsh-backup-plugin
```

重启 `dsh web` 即可生效。

**桌面版**使用独立的 `desktop` 配置档，请先打开一次再完全退出桌面版，然后执行：

```sh
npx @deepseek-ai/dsh plugin --profile desktop add ~\dsh-backup-plugin
```

## 版本兼容

v0.3.0 仅面向 DSH 0.4+（不再兼容 0.3.x 及更早版本）：

```json
"peerDependencies": { "@deepseek-ai/dsh": ">=0.4.0-0 <=0.5.5" }
```

## 卸载（逃生通道）

如果插件异常导致 DSH 无法启动，运行以下命令即可干净卸载（不加载插件代码）：

```sh
npx @deepseek-ai/dsh plugin --profile web remove dsh-backup-plugin
```

更多架构细节与自测命令见 [docs/DETAILED.md](docs/DETAILED.md)。

## License

MIT License
