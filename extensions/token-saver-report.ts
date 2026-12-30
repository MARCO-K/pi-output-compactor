// token-saver-report.ts
//
// RTK-style token savings extension for Pi.
//
// TWO MODES:
//   report mode (default): READ-ONLY. Measures how many input tokens built-in
//     tools (read/grep/find/ls) and bash return into context, and estimates
//     how many an RTK-style compact rewrite would save. Never rewrites or
//     blocks anything.
//   active mode: REWRITES. Compacts the output of read/grep/find/ls and a safe
//     subset of bash commands (rg/grep, find, ls/tree, git status/diff/log,
//     test runners) before it enters context. Never compacts error results,
//     targeted reads (offset/limit), or small outputs.
//
// In active mode /tk-save reports ACTUAL saved tokens (original - compacted);
// the heuristic estimate is still shown as "potential".
//
// Commands:
//   /tk-save                 Show the savings report (both modes).
//   /tk-mode [on|off]        Show or toggle active mode (persisted).
//   /tk-status               Show active thresholds and settings path.
//   /tk-set <key> <value>    Change a threshold or TK_ACTIVE at runtime (persisted).
//
// Settings are read from env vars (TK_ACTIVE, TK_READ_HEAD, ...) and then
// ~/.pi/agent/token-saver-settings.json (written by /tk-mode and /tk-set).
// Env vars take precedence over persisted settings.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isFindToolResult,
  isGrepToolResult,
  isLsToolResult,
  isReadToolResult,
  isBashToolResult,
} from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  CHARS_PER_TOKEN,
  DEFAULT_THRESHOLDS,
  compactBash,
  compactFind,
  compactGrep,
  compactLs,
  compactRead,
  commandKey,
  estimateTokens,
  splitSegments,
  type CompactionThresholds,
} from "./lib/compaction";
import { recordCompaction } from "./lib/compaction-registry";

const SETTINGS_FILE = join(homedir(), ".pi", "agent", "token-saver-settings.json");

interface PersistedSettings {
  active?: boolean;
  thresholds?: Partial<CompactionThresholds>;
}

function loadPersisted(): PersistedSettings {
  try {
    const raw = readFileSync(SETTINGS_FILE, "utf8");
    const parsed = JSON.parse(raw) as PersistedSettings;
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // No settings file yet; defaults/env apply.
  }
  return {};
}

const persisted = loadPersisted();

function envFlag(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined) return fallback;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "on";
}

function envInt(name: string, persistedValue: number | undefined, fallback: number): number {
  const v = process.env[name];
  if (v !== undefined) {
    const n = parseInt(v, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (typeof persistedValue === "number" && Number.isFinite(persistedValue) && persistedValue >= 0) {
    return Math.floor(persistedValue);
  }
  return fallback;
}

let ACTIVE = envFlag("TK_ACTIVE", persisted.active === true);

const thresholds: CompactionThresholds = {
  readHead: envInt("TK_READ_HEAD", persisted.thresholds?.readHead, DEFAULT_THRESHOLDS.readHead),
  readSig: envInt("TK_READ_SIG", persisted.thresholds?.readSig, DEFAULT_THRESHOLDS.readSig),
  grepPerFile: envInt("TK_GREP_PER_FILE", persisted.thresholds?.grepPerFile, DEFAULT_THRESHOLDS.grepPerFile),
  grepLineLen: envInt("TK_GREP_LINE_LEN", persisted.thresholds?.grepLineLen, DEFAULT_THRESHOLDS.grepLineLen),
  grepMaxFiles: envInt("TK_GREP_MAX_FILES", persisted.thresholds?.grepMaxFiles, DEFAULT_THRESHOLDS.grepMaxFiles),
  grepMaxTotal: envInt("TK_GREP_MAX_TOTAL", persisted.thresholds?.grepMaxTotal, DEFAULT_THRESHOLDS.grepMaxTotal),
  lsMax: envInt("TK_LS_MAX", persisted.thresholds?.lsMax, DEFAULT_THRESHOLDS.lsMax),
  findListMax: envInt("TK_FIND_LIST_MAX", persisted.thresholds?.findListMax, DEFAULT_THRESHOLDS.findListMax),
};

const THRESHOLD_KEYS: Record<string, keyof CompactionThresholds> = {
  TK_READ_HEAD: "readHead",
  TK_READ_SIG: "readSig",
  TK_GREP_PER_FILE: "grepPerFile",
  TK_GREP_LINE_LEN: "grepLineLen",
  TK_GREP_MAX_FILES: "grepMaxFiles",
  TK_GREP_MAX_TOTAL: "grepMaxTotal",
  TK_LS_MAX: "lsMax",
  TK_FIND_LIST_MAX: "findListMax",
};

function saveSettings(): void {
  try {
    const data = { active: ACTIVE, thresholds };
    writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch {
    // Best-effort persistence.
  }
}

// Per-command-type compression ratio for bash (used for the potential-savings
// estimate in report mode, and alongside actual savings in active mode).
const BASH_RULES: { test: RegExp; ratio: number; minChars: number }[] = [
  { test: /^(ls|tree|find)\b/, ratio: 0.12, minChars: 80 },
  { test: /^(cat|read|head|tail|bat|type)\s/, ratio: 0.1, minChars: 120 },
  { test: /^(grep|rg|ack|ag)\b/, ratio: 0.25, minChars: 80 },
  { test: /^git status\b/, ratio: 0.08, minChars: 60 },
  { test: /^git diff\b/, ratio: 0.3, minChars: 100 },
  { test: /^git log\b/, ratio: 0.15, minChars: 40 },
  { test: /^git (add|commit|push|pull)\b/, ratio: 0.05, minChars: 20 },
  { test: /(npm test|cargo test|pytest|go test|ruff check)\b/, ratio: 0.15, minChars: 80 },
  { test: /^docker ps\b/, ratio: 0.4, minChars: 60 },
];

const BUILTIN_RATIOS: Record<string, { ratio: number; minChars: number }> = {
  read: { ratio: 0.1, minChars: 120 },
  grep: { ratio: 0.25, minChars: 80 },
  find: { ratio: 0.4, minChars: 60 },
  ls: { ratio: 0.12, minChars: 80 },
};

interface Sample {
  command: string;
  outputChars: number;
  outputTokens: number;
  estimatedSavedTokens: number;
  actualSavedTokens: number;
}

interface Aggregate {
  calls: number;
  outputTokens: number;
  estimatedSavedTokens: number;
  actualSavedTokens: number;
  compactedCalls: number;
}

interface State {
  samples: Sample[];
  totalOutputTokens: number;
  totalEstimatedSavedTokens: number;
  totalActualSavedTokens: number;
  compactedCalls: number;
  byCommand: Map<string, Aggregate>;
}

const MAX_SAMPLES = 500;

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && "text" in block && typeof (block as { text: unknown }).text === "string") {
      out += (block as { text: string }).text + "\n";
    }
  }
  return out;
}

// Report-mode estimate of compressed chars for a tool result.
function estimateCompressedChars(command: string, outputChars: number, toolName?: string): number | null {
  if (toolName && toolName !== "bash") {
    const rule = BUILTIN_RATIOS[toolName];
    if (rule) return Math.max(rule.minChars, outputChars * rule.ratio);
    return null;
  }
  const segments = splitSegments(command);
  if (segments.length === 0) return null;
  let keptFraction = 0;
  let matched = 0;
  for (const seg of segments) {
    const rule = BASH_RULES.find((r) => r.test.test(seg));
    if (rule) {
      keptFraction += rule.ratio;
      matched += 1;
    } else {
      keptFraction += 1;
    }
  }
  if (matched === 0) return null;
  const avgRatio = keptFraction / segments.length;
  const minChars = Math.max(20, outputChars * 0.05);
  return Math.max(minChars, outputChars * avgRatio);
}

// Active-mode dispatcher for built-in tools: returns compact text or null.
function activeCompact(toolName: string, text: string): string | null {
  switch (toolName) {
    case "read":
      return compactRead(text, thresholds.readHead, thresholds.readSig);
    case "grep":
      return compactGrep(text, thresholds.grepPerFile, thresholds.grepLineLen, thresholds.grepMaxFiles, thresholds.grepMaxTotal);
    case "find":
      return compactFind(text, thresholds.findListMax);
    case "ls":
      return compactLs(text, thresholds.lsMax);
    default:
      return null;
  }
}

export default function (pi: ExtensionAPI) {
  const state: State = {
    samples: [],
    totalOutputTokens: 0,
    totalEstimatedSavedTokens: 0,
    totalActualSavedTokens: 0,
    compactedCalls: 0,
    byCommand: new Map(),
  };

  function updateFooter(ctx: { ui: { setWidget: (k: string, l: string[]) => void } }) {
    if (state.totalOutputTokens <= 0) return;
    if (typeof (ctx.ui as { setWidget?: unknown }).setWidget !== "function") return;
    const mode = ACTIVE ? "ACTIVE" : "report";
    let summary: string;
    if (ACTIVE) {
      const pct = (state.totalActualSavedTokens / state.totalOutputTokens) * 100;
      summary = `[${mode}] saved ${state.totalActualSavedTokens.toLocaleString()} tok actual (${pct.toFixed(0)}% of ${state.totalOutputTokens.toLocaleString()}; potential ${state.totalEstimatedSavedTokens.toLocaleString()})`;
    } else {
      const pct = (state.totalEstimatedSavedTokens / state.totalOutputTokens) * 100;
      summary = `[${mode}] ${state.totalEstimatedSavedTokens.toLocaleString()} tok potential savings (${pct.toFixed(0)}% of ${state.totalOutputTokens.toLocaleString()})`;
    }
    ctx.ui.setWidget("tk-save", [summary]);
  }

  pi.on("tool_result", (event, ctx) => {
    let toolName: string;
    let commandForRule: string;
    if (isBashToolResult(event)) {
      toolName = "bash";
      commandForRule = typeof event.input?.command === "string" ? event.input.command : "";
    } else if (isReadToolResult(event)) {
      toolName = "read";
      commandForRule = "read";
    } else if (isGrepToolResult(event)) {
      toolName = "grep";
      commandForRule = "grep";
    } else if (isFindToolResult(event)) {
      toolName = "find";
      commandForRule = "find";
    } else if (isLsToolResult(event)) {
      toolName = "ls";
      commandForRule = "ls";
    } else {
      return;
    }

    const originalText = textOfContent(event.content);
    const outputChars = originalText.length;
    if (outputChars <= 0) return;

    const outputTokens = Math.max(1, estimateTokens(outputChars));
    const estimatedChars = estimateCompressedChars(commandForRule, outputChars, toolName);
    const estimatedSavedTokens = estimatedChars === null ? 0 : Math.max(0, outputTokens - estimateTokens(estimatedChars));

    // ACTIVE mode: compact safe tool results. Skip errors and targeted reads.
    let compact: string | null = null;
    if (ACTIVE && !event.isError) {
      if (toolName === "bash") {
        compact = compactBash(commandForRule, originalText, false, thresholds);
      } else if (toolName === "read") {
        const input = event.input as { offset?: unknown; limit?: unknown } | undefined;
        const targeted = input?.offset !== undefined || input?.limit !== undefined;
        if (!targeted) compact = activeCompact(toolName, originalText);
      } else {
        compact = activeCompact(toolName, originalText);
      }
    }

    let actualSavedTokens = 0;
    if (compact && compact !== originalText && compact.length < originalText.length) {
      const compactedTokens = estimateTokens(compact.length);
      actualSavedTokens = Math.max(0, outputTokens - compactedTokens);
      recordCompaction({
        toolCallId: event.toolCallId,
        originalChars: outputChars,
        compactedChars: compact.length,
        originalTokens: outputTokens,
        compactedTokens,
      });
    } else {
      compact = null;
    }

    const key = commandKey(commandForRule, toolName);
    const agg = state.byCommand.get(key) ?? {
      calls: 0,
      outputTokens: 0,
      estimatedSavedTokens: 0,
      actualSavedTokens: 0,
      compactedCalls: 0,
    };
    agg.calls += 1;
    agg.outputTokens += outputTokens;
    agg.estimatedSavedTokens += estimatedSavedTokens;
    agg.actualSavedTokens += actualSavedTokens;
    if (compact) agg.compactedCalls += 1;
    state.byCommand.set(key, agg);

    state.totalOutputTokens += outputTokens;
    state.totalEstimatedSavedTokens += estimatedSavedTokens;
    state.totalActualSavedTokens += actualSavedTokens;
    if (compact) state.compactedCalls += 1;
    state.samples.push({ command: commandForRule, outputChars, outputTokens, estimatedSavedTokens, actualSavedTokens });
    if (state.samples.length > MAX_SAMPLES) state.samples.shift();

    updateFooter(ctx);

    if (compact) {
      // Replacing content drops structuredContent by pi's middleware contract;
      // that is intentional since it no longer matches the compacted text.
      return { content: [{ type: "text", text: compact }] };
    }
  });

  // /tk-mode: show or toggle active mode.
  pi.registerCommand("tk-mode", {
    description: "Show or toggle token-saver mode: /tk-mode [on|off]",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "on" || arg === "off") {
        ACTIVE = arg === "on";
        saveSettings();
        ctx.ui.notify(`Token saver mode set to ${ACTIVE ? "ACTIVE (rewrites)" : "report (read-only)"} and persisted.`, "info");
        return;
      }
      if (arg && arg !== "status") {
        ctx.ui.notify("Usage: /tk-mode [on|off]", "warning");
        return;
      }
      const mode = ACTIVE ? "ACTIVE (rewrites read/grep/find/ls and safe bash)" : "report (read-only)";
      ctx.ui.notify(`Token saver: ${mode}. Use /tk-mode on|off to change.`, "info");
    },
  });

  // /tk-status: show current settings and thresholds.
  pi.registerCommand("tk-status", {
    description: "Show active token-saver compaction thresholds",
    handler: async (_args, ctx) => {
      const mode = ACTIVE ? "ACTIVE" : "report (read-only)";
      const lines = [
        `mode: ${mode}`,
        `TK_ACTIVE=${ACTIVE ? "1" : "0"}`,
        `TK_READ_HEAD=${thresholds.readHead} (head lines kept per read)`,
        `TK_READ_SIG=${thresholds.readSig} (signature lines per read)`,
        `TK_GREP_PER_FILE=${thresholds.grepPerFile} (matches per file)`,
        `TK_GREP_LINE_LEN=${thresholds.grepLineLen} (max line length)`,
        `TK_GREP_MAX_FILES=${thresholds.grepMaxFiles} (max files shown)`,
        `TK_GREP_MAX_TOTAL=${thresholds.grepMaxTotal} (max total matches)`,
        `TK_LS_MAX=${thresholds.lsMax} (entries kept per ls)`,
        `TK_FIND_LIST_MAX=${thresholds.findListMax} (paths kept before grouping)`,
        `settings: ${SETTINGS_FILE}`,
      ];
      ctx.ui.notify(`Token-saver settings:\n\n${lines.join("\n")}`, "info");
    },
  });

  // /tk-set: change a threshold or TK_ACTIVE at runtime and persist it.
  pi.registerCommand("tk-set", {
    description: "Set a token-saver threshold: /tk-set <KEY> <value> (or TK_ACTIVE on|off)",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      if (parts.length !== 2) {
        ctx.ui.notify(
          `Usage: /tk-set <KEY> <value>\nKeys: TK_ACTIVE (on|off), ${Object.keys(THRESHOLD_KEYS).join(", ")}`,
          "info",
        );
        return;
      }
      const [rawKey, rawValue] = parts;
      const key = rawKey.toUpperCase();
      if (key === "TK_ACTIVE") {
        const v = rawValue.toLowerCase();
        if (!["on", "off", "1", "0", "true", "false"].includes(v)) {
          ctx.ui.notify("TK_ACTIVE expects on|off", "warning");
          return;
        }
        ACTIVE = v === "on" || v === "1" || v === "true";
        saveSettings();
        ctx.ui.notify(`TK_ACTIVE set to ${ACTIVE ? "on" : "off"} and persisted.`, "info");
        return;
      }
      const field = THRESHOLD_KEYS[key];
      if (!field) {
        ctx.ui.notify(`Unknown key: ${rawKey}\nKeys: TK_ACTIVE, ${Object.keys(THRESHOLD_KEYS).join(", ")}`, "warning");
        return;
      }
      const value = parseInt(rawValue, 10);
      if (!Number.isFinite(value) || value < 0) {
        ctx.ui.notify(`${key} expects a non-negative integer`, "warning");
        return;
      }
      thresholds[field] = value;
      saveSettings();
      ctx.ui.notify(`${key} set to ${value} and persisted.`, "info");
    },
  });

  // /tk-save: full report.
  pi.registerCommand("tk-save", {
    description: "Show token savings report",
    handler: async (_args, ctx) => {
      if (state.totalOutputTokens === 0) {
        ctx.ui.notify("No tool output measured yet.", "info");
        return;
      }
      const lines: string[] = [];
      lines.push(`Mode: ${ACTIVE ? "ACTIVE (rewriting)" : "report (read-only)"}`);
      lines.push(`Output tokens measured: ${state.totalOutputTokens.toLocaleString()}`);
      if (ACTIVE) {
        const actualPct = (state.totalActualSavedTokens / state.totalOutputTokens) * 100;
        const estPct = (state.totalEstimatedSavedTokens / state.totalOutputTokens) * 100;
        lines.push(`Actual tokens saved: ${state.totalActualSavedTokens.toLocaleString()} (${actualPct.toFixed(1)}%) across ${state.compactedCalls} compacted calls`);
        lines.push(`Potential savings (estimated): ${state.totalEstimatedSavedTokens.toLocaleString()} (${estPct.toFixed(1)}%)`);
      } else {
        const estPct = (state.totalEstimatedSavedTokens / state.totalOutputTokens) * 100;
        lines.push(`Potential savings (estimated, nothing rewritten): ${state.totalEstimatedSavedTokens.toLocaleString()} (${estPct.toFixed(1)}%)`);
      }
      lines.push("");
      lines.push(ACTIVE ? "By command (actual / estimated):" : "By command (potential savings):");
      const sorted = [...state.byCommand.entries()].sort((a, b) =>
        ACTIVE ? b[1].actualSavedTokens - a[1].actualSavedTokens || b[1].estimatedSavedTokens - a[1].estimatedSavedTokens
          : b[1].estimatedSavedTokens - a[1].estimatedSavedTokens,
      );
      for (const [cmd, agg] of sorted) {
        if (ACTIVE) {
          const actPct = agg.outputTokens > 0 ? (agg.actualSavedTokens / agg.outputTokens) * 100 : 0;
          const estPct = agg.outputTokens > 0 ? (agg.estimatedSavedTokens / agg.outputTokens) * 100 : 0;
          lines.push(
            `  ${cmd}  x${agg.calls} (${agg.compactedCalls} compacted)  actual ${agg.actualSavedTokens.toLocaleString()} tok (${actPct.toFixed(0)}%)  est ${agg.estimatedSavedTokens.toLocaleString()} tok (${estPct.toFixed(0)}%)`,
          );
        } else {
          const pct = agg.outputTokens > 0 ? (agg.estimatedSavedTokens / agg.outputTokens) * 100 : 0;
          lines.push(`  ${cmd}  x${agg.calls}  saved ${agg.estimatedSavedTokens.toLocaleString()} tok (${pct.toFixed(0)}%)`);
        }
      }
      lines.push("");
      lines.push(ACTIVE ? "Active mode: read/grep/find/ls and safe bash outputs were compacted in context." : "Read-only: no outputs were rewritten.");
      lines.push("Token estimates use chars/4.");

      if (ctx.hasUI) {
        // ctx.ui.custom() expects a TUI component factory function, not an
        // options object; use a plain multi-line notification instead.
        ctx.ui.notify(`Token Savings (RTK-style)\n\n${lines.join("\n")}`, "info");
      } else {
        process.stderr.write(lines.join("\n") + "\n");
      }
    },
  });
}
