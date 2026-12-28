> 本文件是插件的详细说明（架构、排除规则、配置优先级、开发与自测），
> 仓库主页简版说明见根目录 [README.zh.md](../README.zh.md)。

# dsh-backup-plugin (v0.3)

个人用 **DSH 0.4+** 轻量增量本地备份插件：在会话页顶部放置「增量备份」按钮，点击后以纯 Node (`node:fs` + `node:zlib`) 在 `<backupsDir>/snapshots/<YYYYMMDD-HHmmss>/` 下生成一份**完整可浏览的增量快照目录树**。

## 核心机制

1. **NTFS / POSIX 硬链接增量快照**
   - 对比上一份快照的 `.backup-manifest.json` 源文件指纹（`srcSize` + `srcMtimeMs` + `repackMode`）。
   - 未变化的文件在备份盘内部直接 `fs.link` 创建硬链接（0 字节额外占用、毫秒级完成）；仅新增或改动的文件执行写入。
   - 若目标盘不支持硬链接（如 exFAT / 部分 SMB 共享），自动降级为普通拷贝并在 manifest 中记录原因。
   - 删旧快照直接删除对应目录，文件系统通过引用计数自动保留仍被新快照引用的数据块。
2. **会话 `.zstd` 无损单帧紧凑重组**
   - DSH 追加写入会话时会产生数万个独立小 zstd 帧，导致单文件虚胖。
   - 插件在首次备份或会话变动时，用 Node 内置 `node:zlib` 解压并按压缩级别 L6 无损重组为单帧标准 `.zstd`（实测体积直接减半，100% 原生兼容 DSH 与标准 `zstd` 工具）。
   - 若遇到正在写入的半帧/异常帧或旧版 Node（无内置 zstd），自动回退原样拷贝，不中断备份。
3. **智能排除与按需开关**
   - **始终排除**（可重建缓存/临时文件）：`cache/`（含 0.4.0 新增 `cache/session-search` SQLite 索引）、`backup/`、`dsh-market/`、`profiles/*/.dsh-market/`、`storages/session_projcache/`、`logs/`、`*.tmp`、`*.lock` 及所有符号链接 / junction。
   - **按需开关**（默认关闭）：`attachments/`（截图与图片附件）、`profiles/*/node_modules/`（保留 `package.json` / `pnpm-lock.yaml` / `cordis*.yml`）。
4. **AI / 人类灾难恢复自描述**
   - 每份快照根目录写入 `RESTORE_GUIDE.md` 与 `.backup-manifest.json`，标明 DSH 版本、`workspace.json` schema 版本（v2/v3）以及全量还原与单会话提取命令。
5. **版本变更里程碑自动固定（`pinned`）**
   - 当检测到 `workspace.json` schema 版本或 DSH `major.minor` 版本变更时，自动将上一份（升级前最后一份）快照标为 `pinned`，避免被 `keep` 轮转淘汰（最多保留 5 份自动固定快照）。

## 配置优先级

**前端设置（`~/.dsh-backup.json`）> profile 补丁（`cordis.patch.yml`）> 内置默认**。

前端入口位于 **设置 → 通用 → 数据**（`settings.general.group.data.item`）：
- `backupsDir`：备份库绝对路径（不得位于 `sourceDir` 内部；留空恢复默认 `<DSH_HOME>-backups`）
- `keep`：保留未固定快照份数（1–999，默认 3）
- `repackZstd`：会话无损紧凑重组（默认 `true`）
- `includeAttachments`：包含图片附件目录（默认 `false`）
- `includeNodeModules`：包含插件 `node_modules`（默认 `false`）

`cordis.patch.yml` 额外支持 `extraExcludes: string[]`（自定义排除前缀列表）与 `timeoutMs`（默认 `180000`）。

## 开发与自测

```sh
pnpm install --no-frozen-lockfile --config.auto-install-peers=false
node test/core.test.mjs      # 枚举排除 / junction / 硬链接复用 / 轮转裁剪 / 升级里程碑固定
node test/snapshot.test.mjs  # zstd 无损重组 / 坏帧回退 / 中文路径 / Windows 锁文件 / 客户端注册冒烟
node test/routes.test.mjs    # HTTP 路由 / 设置持久化校验 / loopback fence
```
