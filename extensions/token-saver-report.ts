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
// Settings are resolved by lib/settings.ts (env vars take precedence over
// persisted settings, which take precedence over defaults). The extension
// holds one Settings object and writes through it.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { homedir } from "node:os";
import { estimateTokens } from "./lib/compaction.ts";
import { classifyResult } from "./lib/tool-events.ts";
import { recordCompaction } from "./lib/compaction-registry.ts";
import {
  THRESHOLD_KEYS,
  loadPersisted,
  resolveSettings,
  savePersisted,
  type Settings,
} from "./lib/settings.ts";
import { commandKey } from "./lib/command-taxonomy.ts";
import { compactToolResult, estimateCompressedChars } from "./lib/compaction-policy.ts";
import { report } from "./lib/report.ts";

const SETTINGS_FILE = join(homedir(), ".pi", "agent", "token-saver-settings.json");

// One Settings object for the whole extension: /tk-mode and /tk-set write
// through it, persist() writes the same object to disk.
const settings: Settings = resolveSettings(process.env, loadPersisted(SETTINGS_FILE));

function persist(): void {
  savePersisted(SETTINGS_FILE, settings);
}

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
    const mode = settings.active ? "ACTIVE" : "report";
    let summary: string;
    if (settings.active) {
      const pct = (state.totalActualSavedTokens / state.totalOutputTokens) * 100;
      summary = `[${mode}] saved ${state.totalActualSavedTokens.toLocaleString()} tok actual (${pct.toFixed(0)}% of ${state.totalOutputTokens.toLocaleString()}; potential ${state.totalEstimatedSavedTokens.toLocaleString()})`;
    } else {
      const pct = (state.totalEstimatedSavedTokens / state.totalOutputTokens) * 100;
      summary = `[${mode}] ${state.totalEstimatedSavedTokens.toLocaleString()} tok potential savings (${pct.toFixed(0)}% of ${state.totalOutputTokens.toLocaleString()})`;
    }
    ctx.ui.setWidget("tk-save", [summary]);
  }

  pi.on("tool_result", (event, ctx) => {
    const classified = classifyResult(event);
    if (!classified) return;
    const { tool, text } = classified;
    const commandForRule = tool === "bash" ? classified.command : tool;
    const outputChars = text.length;
    if (outputChars <= 0) return;

    const outputTokens = Math.max(1, classified.outputTokens);
    const estimatedChars = estimateCompressedChars(commandForRule, outputChars, tool);
    const estimatedSavedTokens = estimatedChars === null ? 0 : Math.max(0, outputTokens - estimateTokens(estimatedChars));

    // ACTIVE mode: compaction decisions (errors, targeted reads, small
    // outputs) are policy and live in lib/compaction-policy.ts. A compaction
    // that returns the text unchanged is a no-op: treat it as no compaction.
    const compacted = compactToolResult(classified, settings.active, settings.thresholds);
    const compact = compacted && compacted !== text && compacted.length < text.length ? compacted : null;

    let actualSavedTokens = 0;
    if (compact) {
      const compactedTokens = estimateTokens(compact.length);
      actualSavedTokens = Math.max(0, outputTokens - compactedTokens);
      recordCompaction({
        toolCallId: classified.toolCallId,
        originalChars: outputChars,
        compactedChars: compact.length,
        originalTokens: outputTokens,
        compactedTokens,
      });
    }

    const key = commandKey(commandForRule, tool);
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
        settings.active = arg === "on";
        persist();
        ctx.ui.notify(`Token saver mode set to ${settings.active ? "ACTIVE (rewrites)" : "report (read-only)"} and persisted.`, "info");
        return;
      }
      if (arg && arg !== "status") {
        ctx.ui.notify("Usage: /tk-mode [on|off]", "warning");
        return;
      }
      const mode = settings.active ? "ACTIVE (rewrites read/grep/find/ls and safe bash)" : "report (read-only)";
      ctx.ui.notify(`Token saver: ${mode}. Use /tk-mode on|off to change.`, "info");
    },
  });

  // /tk-status: show current settings and thresholds.
  pi.registerCommand("tk-status", {
    description: "Show active token-saver compaction thresholds",
    handler: async (_args, ctx) => {
      const t = settings.thresholds;
      const mode = settings.active ? "ACTIVE" : "report (read-only)";
      const lines = [
        `mode: ${mode}`,
        `TK_ACTIVE=${settings.active ? "1" : "0"}`,
        `TK_READ_HEAD=${t.readHead} (head lines kept per read)`,
        `TK_READ_SIG=${t.readSig} (signature lines per read)`,
        `TK_GREP_PER_FILE=${t.grepPerFile} (matches per file)`,
        `TK_GREP_LINE_LEN=${t.grepLineLen} (max line length)`,
        `TK_GREP_MAX_FILES=${t.grepMaxFiles} (max files shown)`,
        `TK_GREP_MAX_TOTAL=${t.grepMaxTotal} (max total matches)`,
        `TK_LS_MAX=${t.lsMax} (entries kept per ls)`,
        `TK_FIND_LIST_MAX=${t.findListMax} (paths kept before grouping)`,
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
        settings.active = v === "on" || v === "1" || v === "true";
        persist();
        ctx.ui.notify(`TK_ACTIVE set to ${settings.active ? "on" : "off"} and persisted.`, "info");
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
      settings.thresholds[field] = value;
      persist();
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
      lines.push(`Mode: ${settings.active ? "ACTIVE (rewriting)" : "report (read-only)"}`);
      lines.push(`Output tokens measured: ${state.totalOutputTokens.toLocaleString()}`);
      if (settings.active) {
        const actualPct = (state.totalActualSavedTokens / state.totalOutputTokens) * 100;
        const estPct = (state.totalEstimatedSavedTokens / state.totalOutputTokens) * 100;
        lines.push(`Actual tokens saved: ${state.totalActualSavedTokens.toLocaleString()} (${actualPct.toFixed(1)}%) across ${state.compactedCalls} compacted calls`);
        lines.push(`Potential savings (estimated): ${state.totalEstimatedSavedTokens.toLocaleString()} (${estPct.toFixed(1)}%)`);
      } else {
        const estPct = (state.totalEstimatedSavedTokens / state.totalOutputTokens) * 100;
        lines.push(`Potential savings (estimated, nothing rewritten): ${state.totalEstimatedSavedTokens.toLocaleString()} (${estPct.toFixed(1)}%)`);
      }
      lines.push("");
      lines.push(settings.active ? "By command (actual / estimated):" : "By command (potential savings):");
      const sorted = [...state.byCommand.entries()].sort((a, b) =>
        settings.active ? b[1].actualSavedTokens - a[1].actualSavedTokens || b[1].estimatedSavedTokens - a[1].estimatedSavedTokens
          : b[1].estimatedSavedTokens - a[1].estimatedSavedTokens,
      );
      for (const [cmd, agg] of sorted) {
        if (settings.active) {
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
      lines.push(settings.active ? "Active mode: read/grep/find/ls and safe bash outputs were compacted in context." : "Read-only: no outputs were rewritten.");
      lines.push("Token estimates use chars/4.");

      report(ctx, "Token Savings (RTK-style)", lines);
    },
  });
}