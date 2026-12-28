/* dsh-backup-plugin v0.3 — web (client) face for DSH 0.4+.
 * Loaded through the dsh client module loader.
 *  - session-header action "Backup" (conversation.session.header.actions)
 *  - preference rows in Settings -> General -> Data (settings.general.group.data.item)
 *
 * UI source-of-truth rules:
 *  - header backup action: compact 28x28 icon button with incremental summary tooltip.
 *  - settings rows: native DSH 0.4 chrome using shared primitives
 *    Button / Input / Switch from @deepseek-ai/dsh-client-ui-primitives.
 *  - localization via ctx.locale.register + `t` props.
 */
window.__ModuleLoader__.load({
  id: "dsh-backup-plugin",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const { useState, useEffect, useCallback, useRef } = React;
    const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    const Button = primitives && primitives.Button;
    const Input = primitives && primitives.Input;
    const Switch = primitives && primitives.Switch;

    const inject = ["slots", "locale"];

    const NS = "dsh-backup";
    const ROUTE_RUN = "/dsh-backup/run";
    const ROUTE_STATE = "/dsh-backup/state";
    const ROUTE_SETTINGS = "/dsh-backup/settings";

    const RUN_TIMEOUT_MS = 30 * 60 * 1000;
    const POLL_INTERVAL_MS = 1200;

    /* ------------------------------------------------------------------ */
    /* Dictionaries                                                        */
    /* ------------------------------------------------------------------ */
    const zh = {
      "action.idle": "增量备份",
      "action.running": "正在创建增量快照…",
      "action.done": "快照完成：{file}（写入 {written} / 总计 {size}，复用 {linked} 项）",
      "action.doneBase": "快照完成：{file}（总计 {size}，共 {entries} 项）",
      "action.fail": "备份失败：{message}",
      "dir.title": "备份保存目录",
      "dir.save": "保存",
      "dir.saving": "保存中…",
      "dir.saved": "已保存（立即生效）",
      "dir.saveFail": "保存失败：{message}",
      "dir.hintAbs": "请输入绝对路径（留空恢复默认）",
      "dir.placeholder": "留空 = 恢复默认",
      "keep.title": "保留快照份数",
      "keep.hint": "1–999 的整数，默认 3（版本升级前里程碑自动额外保护）；清空恢复默认",
      "keep.bad": "份数需为 1–999 的整数",
      "opt.title": "增量快照内容选项",
      "opt.repack.title": "会话无损紧凑重组（zstd）",
      "opt.repack.desc": "将 DSH 追加产生的碎片帧合并为单帧标准 .zstd（通常可省 ~50% 体积，100% 原生兼容）",
      "opt.repack.unavailable": "当前 Node 运行时不支持内置 zstd，已自动回退原样拷贝",
      "opt.att.title": "包含图片附件（attachments/）",
      "opt.att.desc": "默认排除截图与图片附件以保持轻量；开启后仍通过硬链接增量复用",
      "opt.nm.title": "包含插件依赖（node_modules）",
      "opt.nm.desc": "默认仅备份插件清单与配置，切换 Node.js 后重装依赖更安全",
      "opt.status": "快照存放于 {dir} · 当前已保留 {count} 份{latest}",
      "opt.latest": "（最新 {id}，总计 {size}）",
      "opt.saved": "选项已保存（立即生效）",
      "src.stored": "自定义 · 存于 ~/.dsh-backup.json",
      "src.patch": "来自 profile 配置覆盖",
      "src.default": "默认值",
      "load.retrying": "读取设置失败，正在重试…",
    };

    const en = {
      "action.idle": "Incremental Backup",
      "action.running": "Creating snapshot…",
      "action.done": "Snapshot ready: {file} (wrote {written} / total {size}, {linked} linked)",
      "action.doneBase": "Snapshot ready: {file} (total {size}, {entries} files)",
      "action.fail": "Backup failed: {message}",
      "dir.title": "Backup directory",
      "dir.save": "Save",
      "dir.saving": "Saving…",
      "dir.saved": "Saved (applied now)",
      "dir.saveFail": "Save failed: {message}",
      "dir.hintAbs": "Enter an absolute path (leave empty for default)",
      "dir.placeholder": "Leave empty to reset to default",
      "keep.title": "Snapshots to keep",
      "keep.hint": "Integer 1–999, default 3 (pre-upgrade milestones are pinned automatically)",
      "keep.bad": "Keep must be an integer 1–999",
      "opt.title": "Incremental snapshot options",
      "opt.repack.title": "Lossless session zstd repack",
      "opt.repack.desc": "Merge fragmented zstd frames into one standard frame (~50% smaller, 100% DSH-compatible)",
      "opt.repack.unavailable": "Native zstd unavailable in this Node runtime; copying raw bytes",
      "opt.att.title": "Include image attachments (attachments/)",
      "opt.att.desc": "Excluded by default to keep snapshots small; deduplicated via hardlinks when enabled",
      "opt.nm.title": "Include plugin node_modules",
      "opt.nm.desc": "Excluded by default (manifests & configs are still backed up; safer across Node upgrades)",
      "opt.status": "Snapshots in {dir} · {count} stored{latest}",
      "opt.latest": " (latest {id}, {size})",
      "opt.saved": "Options saved (applied now)",
      "src.stored": "Custom · stored in ~/.dsh-backup.json",
      "src.patch": "From profile config override",
      "src.default": "Default",
      "load.retrying": "Couldn't load settings — retrying…",
    };

    const ZHLIKE = typeof navigator !== "undefined" && /^zh\b/i.test(navigator.language || "");

    function interpolate(text, params) {
      if (!params) return text;
      return String(text).replace(/\{(\w+)\}/g, (_, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `{${name}}`,
      );
    }

    function makeT(dict, isZh) {
      return (key, params) => {
        const raw = dict[key] ?? (isZh ? zh[key] : en[key]) ?? key;
        return interpolate(raw, params);
      };
    }

    function resolveT(props) {
      if (props && typeof props.t === "function") return props.t;
      return makeT(ZHLIKE ? zh : en, ZHLIKE);
    }

    /* ------------------------------------------------------------------ */
    /* Styles                                                              */
    /* ------------------------------------------------------------------ */
    const CSS_ID = "dsh-backup-plugin/styles.css";
    const CSS = [
      ".dbp-action{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,currentColor);cursor:pointer;border-radius:6px}",
      ".dbp-action:hover{background:color-mix(in srgb,currentColor 10%,transparent);color:var(--dsw-alias-label-secondary,currentColor)}",
      ".dbp-action:disabled{cursor:default;opacity:.55}",
      ".dbp-action svg{display:block}",
      ".dbp-action[data-state=error]{color:#d64541}",
      ".dbp-action[data-state=ok]{color:#1f9d55}",
      ".dbp-spin{animation:dbpSpin .9s linear infinite}",
      "@keyframes dbpSpin{to{transform:rotate(360deg)}}",
      ".dbp-row{border-bottom:.5px solid var(--dsw-alias-border-l2);flex-direction:column;gap:8px;padding:16px 0;display:flex}",
      ".dbp-title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}",
      ".dbp-desc{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
      ".dbp-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:18px;min-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dbp-meta[data-state=error]{color:var(--dsw-alias-label-error)}",
      ".dbp-meta[data-state=ok]{color:var(--dsw-alias-state-success-primary)}",
      ".dbp-controls{align-items:center;gap:8px;min-width:0;display:flex}",
      ".dbp-toggle-list{display:flex;flex-direction:column;gap:12px;margin-top:4px}",
      ".dbp-toggle-item{display:flex;align-items:center;justify-content:space-between;gap:16px}",
      ".dbp-toggle-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}",
      ".dbp-toggle-label{color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}",
    ].join("");

    function injectCss() {
      if (typeof document === "undefined") return;
      if (document.querySelector("style[data-plugin-css=" + JSON.stringify(CSS_ID) + "]") !== null) return;
      const tag = document.createElement("style");
      tag.dataset.plugin = "dsh-backup-plugin";
      tag.dataset.pluginCss = CSS_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    function BackupGlyph({ className }) {
      return React.createElement(
        "svg",
        {
          className,
          width: 17,
          height: 17,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.9,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        },
        React.createElement("path", { d: "M3 10.5V19a1.5 1.5 0 0 0 1.5 1.5h15A1.5 1.5 0 0 0 21 19v-8.5" }),
        React.createElement("path", { d: "M12 3.5v9" }),
        React.createElement("path", { d: "M8 7.5l4-4 4 4" }),
        React.createElement("path", { d: "M3 10.5h18" }),
      );
    }

    function fmtBytes(bytes) {
      if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "0 KB";
      if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
      if (bytes === 0) return "0 KB";
      return Math.max(1, Math.round(bytes / 1024)) + " KB";
    }

    function formatRunSummary(t, run) {
      if (!run) return "";
      const file = run.id || run.file || "";
      const size = fmtBytes(run.bytes ?? run.storedBytes ?? 0);
      if (typeof run.linkedCount === "number" && run.linkedCount > 0) {
        return t("action.done", {
          file,
          written: fmtBytes(run.writtenBytes ?? 0),
          size,
          linked: run.linkedCount,
        });
      }
      return t("action.doneBase", {
        file,
        size,
        entries: run.entries ?? run.files ?? 0,
      });
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function requestJson(url, opts = {}) {
      const {
        method = "GET",
        body,
        timeoutMs = 8000,
        attempts = 4,
        delays = [250, 800, 2000],
      } = opts;
      let lastErr;
      for (let i = 0; i < attempts; i += 1) {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
          const res = await fetch(url, {
            method,
            headers: body !== undefined ? { "content-type": "application/json" } : undefined,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller ? controller.signal : undefined,
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data || data.ok !== true) {
            const message = (data && data.error && data.error.message) || `HTTP ${res.status}`;
            const err = new Error(message);
            err.status = res.status;
            err.code = data && data.error && data.error.code;
            throw err;
          }
          return data;
        } catch (err) {
          lastErr = err;
          const hasStatus = Boolean(err && err.status);
          if (typeof console !== "undefined" && console.warn) {
            console.warn(
              "[dsh-backup] request failed:",
              method,
              url,
              err && err.name,
              err && err.message,
              `(attempt ${i + 1}/${attempts})`,
            );
          }
          if (hasStatus || i === attempts - 1) break;
          await sleep(delays[Math.min(i, delays.length - 1)]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      throw lastErr;
    }

    async function waitForRun(startedAt, attempts = 1500) {
      let sawBusy = false;
      for (let i = 0; i < attempts; i += 1) {
        let state = null;
        try {
          state = await requestJson(ROUTE_STATE, { timeoutMs: 6000, attempts: 2, delays: [400] });
        } catch {
          /* keep polling through transient failures */
        }
        if (state) {
          if (state.busy) sawBusy = true;
          const finished = state.lastRun && Date.parse(state.lastRun.finishedAt || 0);
          if (!state.busy && finished && finished >= startedAt - 2000) return state.lastRun;
          if (!state.busy && !sawBusy && Date.now() > startedAt + 8000) {
            throw new Error("backup request was interrupted before the host started");
          }
        }
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error("timed out waiting for the backup to finish");
    }

    /* ------------------------------------------------------------------ */
    /* Header backup action                                                */
    /* ------------------------------------------------------------------ */
    function BackupAction(props) {
      injectCss();
      const t = resolveT(props);
      const [phase, setPhase] = useState("idle");
      const [note, setNote] = useState(null);
      const [message, setMessage] = useState("");

      useEffect(() => {
        let alive = true;
        requestJson(ROUTE_STATE, { timeoutMs: 6000, attempts: 5 })
          .then((state) => {
            if (!alive) return;
            if (state.lastRun) setNote(state.lastRun);
            else if (Array.isArray(state.backups) && state.backups.length > 0) setNote(state.backups[0]);
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, []);

      const run = useCallback(async () => {
        setPhase("running");
        setMessage("");
        const startedAt = Date.now();
        try {
          let data;
          try {
            data = await requestJson(ROUTE_RUN, {
              method: "POST",
              body: {},
              timeoutMs: RUN_TIMEOUT_MS,
              attempts: 1,
            });
          } catch (err) {
            if ((err && err.status === 409) || !(err && err.status)) {
              data = await waitForRun(startedAt);
            } else {
              throw err;
            }
          }
          if (data && data.ok === false) {
            throw new Error((data.error && data.error.message) || "backup failed");
          }
          setNote(data);
          setPhase("ok");
          setMessage(formatRunSummary(t, data));
          setTimeout(() => setPhase((p) => (p === "ok" ? "idle" : p)), 3000);
        } catch (err) {
          setPhase("error");
          setMessage(t("action.fail", { message: err && err.message ? err.message : String(err) }));
          setTimeout(() => setPhase((p) => (p === "error" ? "idle" : p)), 6000);
        }
      }, [t]);

      const busy = phase === "running";
      const title =
        phase === "running"
          ? t("action.running")
          : message && (phase === "error" || phase === "ok")
            ? message
            : note
              ? `${t("action.idle")} · ${formatRunSummary(t, note)}`
              : t("action.idle");

      return React.createElement(
        "button",
        {
          type: "button",
          className: "dbp-action" + (busy ? " dbp-spin" : ""),
          "data-state": phase === "error" ? "error" : phase === "ok" ? "ok" : undefined,
          title,
          "aria-label": title,
          disabled: busy,
          onClick: busy ? undefined : run,
        },
        React.createElement(BackupGlyph),
      );
    }

    /* ------------------------------------------------------------------ */
    /* Settings rows (Settings -> General -> Data)                         */
    /* ------------------------------------------------------------------ */
    function sourceCaption(t, hasStored, hasPatch) {
      if (hasStored) return t("src.stored");
      if (hasPatch) return t("src.patch");
      return t("src.default");
    }

    function useBackupEndpoint(url) {
      const [state, setState] = useState({ loading: true, data: null, error: null });
      const rounds = useRef(0);
      const aliveRef = useRef(true);

      const load = useCallback(async () => {
        try {
          const data = await requestJson(url, {
            timeoutMs: 6000,
            attempts: 3,
            delays: [300, 900],
          });
          if (!aliveRef.current) return;
          rounds.current = 0;
          setState({ loading: false, data, error: null });
        } catch (err) {
          if (!aliveRef.current) return;
          rounds.current += 1;
          setState({ loading: false, data: null, error: err });
          if (rounds.current <= 6) setTimeout(load, 5000);
        }
      }, [url]);

      useEffect(() => {
        aliveRef.current = true;
        load();
        return () => {
          aliveRef.current = false;
        };
      }, [load]);

      return { ...state, reload: load };
    }

    function SettingsDirRow(props) {
      injectCss();
      const t = resolveT(props);
      const [value, setValue] = useState("");
      const [status, setStatus] = useState("idle");
      const [meta, setMeta] = useState("");
      const settings = useBackupEndpoint(ROUTE_SETTINGS);

      useEffect(() => {
        if (settings.data) {
          setValue(settings.data.effective.backupsDir);
          setStatus((s) => (s === "saving" ? s : "idle"));
          setMeta(
            sourceCaption(
              t,
              Boolean(
                settings.data.stored &&
                  typeof settings.data.stored.backupsDir === "string" &&
                  settings.data.stored.backupsDir,
              ),
              Boolean(settings.data.patch && typeof settings.data.patch.backupsDir === "string"),
            ),
          );
        } else if (settings.error) {
          setStatus("error");
          setMeta(t("load.retrying"));
        }
      }, [settings.data, settings.error, t]);

      const save = useCallback(async () => {
        const raw = value.trim();
        if (raw && !/^[a-zA-Z]:[\\/]|^\\\\|^\//.test(raw)) {
          setStatus("error");
          setMeta(t("dir.hintAbs"));
          return;
        }
        setStatus("saving");
        setMeta(t("dir.saving"));
        try {
          const res = await requestJson(ROUTE_SETTINGS, {
            method: "POST",
            body: { backupsDir: raw },
            timeoutMs: 15000,
            attempts: 3,
            delays: [300, 900],
          });
          setValue(res.effective.backupsDir);
          setStatus("ok");
          setMeta(
            `${t("dir.saved")} · ${sourceCaption(
              t,
              Boolean(res.stored && typeof res.stored.backupsDir === "string" && res.stored.backupsDir),
              Boolean(res.patch && typeof res.patch.backupsDir === "string"),
            )}`,
          );
        } catch (err) {
          setStatus("error");
          setMeta(t("dir.saveFail", { message: err && err.message ? err.message : String(err) }));
        }
      }, [value, t]);

      return React.createElement(
        "div",
        { className: "dbp-row" },
        React.createElement("div", { className: "dbp-title" }, t("dir.title")),
        React.createElement(
          "div",
          { className: "dbp-controls" },
          Input
            ? React.createElement(Input, {
                type: "text",
                spellCheck: false,
                value,
                disabled: status === "saving",
                placeholder: t("dir.placeholder"),
                style: { flex: "1 1 auto", minWidth: 0 },
                onChange: (e) => {
                  setValue(e.target.value);
                  if (status === "ok" || status === "error") setStatus("idle");
                },
                onKeyDown: (e) => {
                  if (e.key === "Enter") save();
                },
              })
            : React.createElement("input", {
                type: "text",
                value,
                onChange: (e) => setValue(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter") save();
                },
              }),
          Button
            ? React.createElement(
                Button,
                { variant: "outline", disabled: status === "saving", onClick: save },
                t("dir.save"),
              )
            : React.createElement("button", { type: "button", onClick: save }, t("dir.save")),
        ),
        React.createElement("div", { className: "dbp-meta", "data-state": status }, meta),
      );
    }

    function SettingsKeepRow(props) {
      injectCss();
      const t = resolveT(props);
      const [value, setValue] = useState("");
      const [status, setStatus] = useState("idle");
      const [meta, setMeta] = useState("");
      const settings = useBackupEndpoint(ROUTE_SETTINGS);

      useEffect(() => {
        if (settings.data) {
          setValue(String(settings.data.effective.keep));
          setStatus((s) => (s === "saving" ? s : "idle"));
          setMeta(
            sourceCaption(
              t,
              Boolean(settings.data.stored && Number.isInteger(settings.data.stored.keep)),
              Boolean(settings.data.patch && Number.isInteger(settings.data.patch.keep)),
            ),
          );
        } else if (settings.error) {
          setStatus("error");
          setMeta(t("load.retrying"));
        }
      }, [settings.data, settings.error, t]);

      const save = useCallback(async () => {
        const raw = value.trim();
        if (raw !== "" && (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 999)) {
          setStatus("error");
          setMeta(t("keep.bad"));
          return;
        }
        setStatus("saving");
        setMeta(t("dir.saving"));
        try {
          const res = await requestJson(ROUTE_SETTINGS, {
            method: "POST",
            body: { keep: raw === "" ? null : Number(raw) },
            timeoutMs: 15000,
            attempts: 3,
            delays: [300, 900],
          });
          setValue(String(res.effective.keep));
          setStatus("ok");
          setMeta(
            `${t("dir.saved")} · ${sourceCaption(
              t,
              Boolean(res.stored && Number.isInteger(res.stored.keep)),
              Boolean(res.patch && Number.isInteger(res.patch.keep)),
            )}`,
          );
        } catch (err) {
          setStatus("error");
          setMeta(t("dir.saveFail", { message: err && err.message ? err.message : String(err) }));
        }
      }, [value, t]);

      return React.createElement(
        "div",
        { className: "dbp-row" },
        React.createElement("div", { className: "dbp-title" }, t("keep.title")),
        React.createElement(
          "div",
          { className: "dbp-controls" },
          Input
            ? React.createElement(Input, {
                type: "number",
                min: 1,
                max: 999,
                value,
                disabled: status === "saving",
                placeholder: "3",
                style: { flex: "1 1 auto", minWidth: 0 },
                onChange: (e) => {
                  setValue(e.target.value);
                  if (status === "ok" || status === "error") setStatus("idle");
                },
                onKeyDown: (e) => {
                  if (e.key === "Enter") save();
                },
              })
            : React.createElement("input", {
                type: "number",
                value,
                onChange: (e) => setValue(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter") save();
                },
              }),
          Button
            ? React.createElement(
                Button,
                { variant: "outline", disabled: status === "saving", onClick: save },
                t("dir.save"),
              )
            : React.createElement("button", { type: "button", onClick: save }, t("dir.save")),
        ),
        React.createElement("div", { className: "dbp-meta", "data-state": status }, meta || t("keep.hint")),
      );
    }

    function ToggleControl({ checked, disabled, label, onChange }) {
      if (Switch) {
        return React.createElement(Switch, { checked, disabled, label, onChange });
      }
      return React.createElement("input", {
        type: "checkbox",
        checked,
        disabled,
        "aria-label": label,
        onChange: (e) => onChange(Boolean(e.target.checked)),
      });
    }

    function SettingsOptionsRow(props) {
      injectCss();
      const t = resolveT(props);
      const stateReq = useBackupEndpoint(ROUTE_STATE);
      const [opts, setOpts] = useState({
        repackZstd: true,
        includeAttachments: false,
        includeNodeModules: false,
      });
      const [savingKey, setSavingKey] = useState(null);
      const [status, setStatus] = useState("idle");
      const [meta, setMeta] = useState("");

      useEffect(() => {
        if (stateReq.data && stateReq.data.effective) {
          const eff = stateReq.data.effective;
          setOpts({
            repackZstd: eff.repackZstd !== false,
            includeAttachments: Boolean(eff.includeAttachments),
            includeNodeModules: Boolean(eff.includeNodeModules),
          });
          const backups = Array.isArray(stateReq.data.backups) ? stateReq.data.backups : [];
          const latest = backups[0];
          setStatus("idle");
          setMeta(
            t("opt.status", {
              dir: eff.snapshotsDir || eff.backupsDir,
              count: backups.length,
              latest: latest ? t("opt.latest", { id: latest.id, size: fmtBytes(latest.storedBytes ?? latest.size) }) : "",
            }),
          );
        } else if (stateReq.error) {
          setStatus("error");
          setMeta(t("load.retrying"));
        }
      }, [stateReq.data, stateReq.error, t]);

      const toggle = useCallback(
        async (key, nextVal) => {
          setSavingKey(key);
          setStatus("saving");
          setMeta(t("dir.saving"));
          const prev = opts;
          setOpts({ ...opts, [key]: nextVal });
          try {
            const res = await requestJson(ROUTE_SETTINGS, {
              method: "POST",
              body: { [key]: nextVal },
              timeoutMs: 15000,
              attempts: 3,
              delays: [300, 900],
            });
            setOpts({
              repackZstd: res.effective.repackZstd !== false,
              includeAttachments: Boolean(res.effective.includeAttachments),
              includeNodeModules: Boolean(res.effective.includeNodeModules),
            });
            setStatus("ok");
            setMeta(t("opt.saved"));
          } catch (err) {
            setOpts(prev);
            setStatus("error");
            setMeta(t("dir.saveFail", { message: err && err.message ? err.message : String(err) }));
          } finally {
            setSavingKey(null);
          }
        },
        [opts, t],
      );

      const nativeZstd = !stateReq.data || stateReq.data.nativeZstdAvailable !== false;
      const items = [
        {
          key: "repackZstd",
          title: t("opt.repack.title"),
          desc: nativeZstd ? t("opt.repack.desc") : t("opt.repack.unavailable"),
          checked: opts.repackZstd,
          disabled: savingKey !== null || !nativeZstd,
        },
        {
          key: "includeAttachments",
          title: t("opt.att.title"),
          desc: t("opt.att.desc"),
          checked: opts.includeAttachments,
          disabled: savingKey !== null,
        },
        {
          key: "includeNodeModules",
          title: t("opt.nm.title"),
          desc: t("opt.nm.desc"),
          checked: opts.includeNodeModules,
          disabled: savingKey !== null,
        },
      ];

      return React.createElement(
        "div",
        { className: "dbp-row" },
        React.createElement("div", { className: "dbp-title" }, t("opt.title")),
        React.createElement(
          "div",
          { className: "dbp-toggle-list" },
          items.map((item) =>
            React.createElement(
              "div",
              { key: item.key, className: "dbp-toggle-item" },
              React.createElement(
                "div",
                { className: "dbp-toggle-copy" },
                React.createElement("div", { className: "dbp-toggle-label" }, item.title),
                React.createElement("div", { className: "dbp-desc" }, item.desc),
              ),
              React.createElement(ToggleControl, {
                checked: item.checked,
                disabled: item.disabled,
                label: item.title,
                onChange: (next) => toggle(item.key, next),
              }),
            ),
          ),
        ),
        React.createElement("div", { className: "dbp-meta", "data-state": status }, meta),
      );
    }

    /* ------------------------------------------------------------------ */
    /* Client plugin body (DSH 0.4+)                                       */
    /* ------------------------------------------------------------------ */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-backup: dictionaries");
      ctx.slots.inject("conversation.session.header.actions", () =>
        ctx.slots.register(
          { name: "conversation.session.header.actions", id: "dsh-backup", order: 30, locale: NS },
          BackupAction,
        ),
      );
      ctx.slots.inject("settings.general.group.data.item", () =>
        ctx.slots.register(
          { name: "settings.general.group.data.item", id: "dsh-backup.dir", order: 40, locale: NS },
          SettingsDirRow,
        ),
      );
      ctx.slots.inject("settings.general.group.data.item", () =>
        ctx.slots.register(
          { name: "settings.general.group.data.item", id: "dsh-backup.keep", order: 41, locale: NS },
          SettingsKeepRow,
        ),
      );
      ctx.slots.inject("settings.general.group.data.item", () =>
        ctx.slots.register(
          { name: "settings.general.group.data.item", id: "dsh-backup.options", order: 42, locale: NS },
          SettingsOptionsRow,
        ),
      );
    }

    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
