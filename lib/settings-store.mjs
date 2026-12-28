// dsh-backup-plugin — runtime settings store (pure Node, no external deps).
// The web Settings menu writes UI-level overrides through the plugin's own
// HTTP routes into a small JSON file OUTSIDE the DSH home
// (default: ~/.dsh-backup.json). Precedence for every effective value is:
//   stored (this file)  >  profile patch config  >  built-in defaults.
// An empty string / null stored value clears that key (falls back to patch/default).
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

export const SETTINGS_FILENAME = ".dsh-backup.json";
export const DEFAULT_KEEP = 3;
export const DEFAULT_INCLUDE_ATTACHMENTS = false;
export const DEFAULT_INCLUDE_NODE_MODULES = false;
export const DEFAULT_REPACK_ZSTD = true;

function parse(data) {
  if (data && typeof data === "object" && !Array.isArray(data)) return data;
  return {};
}

/** @returns {Promise<Record<string, unknown>>} current stored overrides ({} when missing). */
export async function loadStored(file) {
  try {
    return parse(JSON.parse(await fsp.readFile(file, "utf8")));
  } catch {
    return {};
  }
}

/** Synchronous variant (used during the sync plugin apply()). */
export function loadStoredSync(file) {
  try {
    return parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

/** Atomic write of the stored overrides object. */
export async function writeStored(file, stored) {
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(stored, null, 2) + "\n", "utf8");
  await fsp.rename(tmp, file);
}

/** Strip only the keys this plugin manages from a raw patch config object. */
export function pickPatch(config) {
  const out = {};
  if (config && typeof config === "object") {
    if (typeof config.backupsDir === "string" && config.backupsDir.trim()) {
      out.backupsDir = config.backupsDir.trim();
    }
    if (Number.isInteger(config.keep)) out.keep = config.keep;
    if (typeof config.includeAttachments === "boolean") out.includeAttachments = config.includeAttachments;
    if (typeof config.includeNodeModules === "boolean") out.includeNodeModules = config.includeNodeModules;
    if (typeof config.repackZstd === "boolean") out.repackZstd = config.repackZstd;
  }
  return out;
}

function resolveBool(storedVal, patchVal, fallback) {
  if (typeof storedVal === "boolean") return storedVal;
  if (typeof patchVal === "boolean") return patchVal;
  return fallback;
}

/**
 * Compute the effective resolved settings from stored + patch layers.
 * @returns {{
 *   backupsDir: string,
 *   keep: number,
 *   includeAttachments: boolean,
 *   includeNodeModules: boolean,
 *   repackZstd: boolean,
 *   stored: object,
 *   patch: object,
 *   settingsPath: string
 * }}
 */
export function effectiveFrom({ home, settingsFile, patch, stored }) {
  const patched = pickPatch(patch);
  const s = stored && typeof stored === "object" ? stored : {};
  const storedBkp = typeof s.backupsDir === "string" ? s.backupsDir.trim() : "";
  const patchBkp = typeof patched.backupsDir === "string" ? patched.backupsDir : "";
  const storedKeep = Number.isInteger(s.keep) ? s.keep : NaN;
  const patchKeep = Number.isInteger(patched.keep) ? patched.keep : NaN;
  return {
    backupsDir: path.resolve(storedBkp || patchBkp || `${home}-backups`),
    keep: Number.isInteger(storedKeep) ? storedKeep : Number.isInteger(patchKeep) ? patchKeep : DEFAULT_KEEP,
    includeAttachments: resolveBool(s.includeAttachments, patched.includeAttachments, DEFAULT_INCLUDE_ATTACHMENTS),
    includeNodeModules: resolveBool(s.includeNodeModules, patched.includeNodeModules, DEFAULT_INCLUDE_NODE_MODULES),
    repackZstd: resolveBool(s.repackZstd, patched.repackZstd, DEFAULT_REPACK_ZSTD),
    stored: s,
    patch: patched,
    settingsPath: settingsFile,
  };
}

/** Sync shorthand used at plugin boot. */
export function effectiveSettingsSync({ home, settingsFile, patch }) {
  return effectiveFrom({ home, settingsFile, patch, stored: loadStoredSync(settingsFile) });
}
