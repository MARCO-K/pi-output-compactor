// settings.ts
//
// Token-saver settings: a pure resolve over env vars, persisted settings, and
// defaults (env > persisted > defaults), plus thin disk adapters. The resolve
// is where the precedence rules live, so it is the one place to test them.

import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_THRESHOLDS, type CompactionThresholds } from "./compaction.ts";

export interface PersistedSettings {
  active?: boolean;
  thresholds?: Partial<CompactionThresholds>;
}

export interface Settings {
  active: boolean;
  thresholds: CompactionThresholds;
}

export const THRESHOLD_KEYS: Record<string, keyof CompactionThresholds> = {
  TK_READ_HEAD: "readHead",
  TK_READ_SIG: "readSig",
  TK_GREP_PER_FILE: "grepPerFile",
  TK_GREP_LINE_LEN: "grepLineLen",
  TK_GREP_MAX_FILES: "grepMaxFiles",
  TK_GREP_MAX_TOTAL: "grepMaxTotal",
  TK_LS_MAX: "lsMax",
  TK_FIND_LIST_MAX: "findListMax",
};

function envFlag(env: Record<string, string | undefined>, name: string, fallback: boolean): boolean {
  const v = env[name];
  if (v === undefined) return fallback;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "on";
}

function envInt(
  env: Record<string, string | undefined>,
  name: string,
  persistedValue: number | undefined,
  fallback: number,
): number {
  const v = env[name];
  if (v !== undefined) {
    const n = parseInt(v, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (typeof persistedValue === "number" && Number.isFinite(persistedValue) && persistedValue >= 0) {
    return Math.floor(persistedValue);
  }
  return fallback;
}

/** Pure precedence resolve: env > persisted > defaults. */
export function resolveSettings(
  env: Record<string, string | undefined>,
  persisted: PersistedSettings,
  defaults: CompactionThresholds = DEFAULT_THRESHOLDS,
): Settings {
  return {
    active: envFlag(env, "TK_ACTIVE", persisted.active === true),
    thresholds: {
      readHead: envInt(env, "TK_READ_HEAD", persisted.thresholds?.readHead, defaults.readHead),
      readSig: envInt(env, "TK_READ_SIG", persisted.thresholds?.readSig, defaults.readSig),
      grepPerFile: envInt(env, "TK_GREP_PER_FILE", persisted.thresholds?.grepPerFile, defaults.grepPerFile),
      grepLineLen: envInt(env, "TK_GREP_LINE_LEN", persisted.thresholds?.grepLineLen, defaults.grepLineLen),
      grepMaxFiles: envInt(env, "TK_GREP_MAX_FILES", persisted.thresholds?.grepMaxFiles, defaults.grepMaxFiles),
      grepMaxTotal: envInt(env, "TK_GREP_MAX_TOTAL", persisted.thresholds?.grepMaxTotal, defaults.grepMaxTotal),
      lsMax: envInt(env, "TK_LS_MAX", persisted.thresholds?.lsMax, defaults.lsMax),
      findListMax: envInt(env, "TK_FIND_LIST_MAX", persisted.thresholds?.findListMax, defaults.findListMax),
    },
  };
}

/** Disk adapter: read persisted settings, tolerating a missing/broken file. */
export function loadPersisted(file: string): PersistedSettings {
  try {
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as PersistedSettings;
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // No settings file yet; defaults/env apply.
  }
  return {};
}

/** Disk adapter: best-effort write of the current settings. */
export function savePersisted(file: string, settings: Settings): void {
  try {
    const data = { active: settings.active, thresholds: settings.thresholds };
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch {
    // Best-effort persistence.
  }
}