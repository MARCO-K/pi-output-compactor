// token-saver-report.ts
//
// RTK-style token savings extension for Pi.
//
// Lineage: part of the holocen/pi-token-trimmer family of slim pi
// extensions (MIT, by @holocen) — https://github.com/holocen/pi-token-trimmer
// The compaction approach is "RTK-style" after rtk-ai/rtk (Apache-2.0) —
// https://github.com/rtk-ai/rtk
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

// Compaction failures are counted and surfaced in /tk-save; they degrade to
// "no compaction" rather than erroring on the tool result.
let compactionFailures = 0;

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { homedir } from "node:os";
import { estimateTokens, stripAnsi } from "./lib/compaction.ts";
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
import { tryCompactToolResult, estimateCompressedChars } from "./lib/compaction-policy.ts";
import { SessionDedup, dedupReference } from "./lib/session-dedup.ts";
import { cacheDir, offloadPointer, writeOffloadedText } from "./lib/output-cache.ts";
import { SavingsLedger, formatFooter, formatReport } from "./lib/savings-ledger.ts";
import { report } from "./lib/report.ts";

const SETTINGS_FILE = join(homedir(), ".pi", "agent", "token-saver-settings.json");

// One Settings object for the whole extension: /tk-mode and /tk-set write
// through it, persist() writes the same object to disk.
const settings: Settings = resolveSettings(process.env, loadPersisted(SETTINGS_FILE));

function persist(): void {
  savePersisted(SETTINGS_FILE, settings);
}

// Per-built-in-tool ratios and the ACTIVE-mode decision live in
// lib/compaction-policy.ts; savings accounting and report rendering live in
// lib/savings-ledger.ts. The extension holds only pi wiring and state.

export default function (pi: ExtensionAPI) {
  const ledger = new SavingsLedger();
  const dedup = new SessionDedup();

  // Session boundary: dedup references never span sessions.
  pi.on("session_start", () => {
    dedup.clear();
  });

  function updateFooter(ctx: { ui: { setWidget: (k: string, l: string[]) => void } }) {
    if (typeof (ctx.ui as { setWidget?: unknown }).setWidget !== "function") return;
    const footer = formatFooter(ledger.summary(), settings.active);
    if (footer) ctx.ui.setWidget("tk-save", [footer]);
  }

  pi.on("tool_result", (event, ctx) => {
    const classified = classifyResult(event);
    if (!classified) return;
    const { tool, text } = classified;
    const commandForRule = tool === "bash" ? classified.command : tool;
    const outputChars = text.length;
    if (outputChars <= 0) return;

    const outputTokens = Math.max(1, classified.outputTokens);
    const key = commandKey(commandForRule, tool);

    // ACTIVE mode works on cleaned text: ANSI escape codes cost real tokens
    // and break line templates. Report mode stays read-only on the raw text.
    const stripped = settings.active && !classified.isError ? stripAnsi(text) : text;
    const workText = stripped.length < text.length ? stripped : text;

    // ACTIVE mode, step 1 — session dedup: an exact repeat of tool output
    // becomes a short reference instead of a full re-delivery. A referenced
    // duplicate is released, so a deliberate re-request always gets content.
    if (settings.active && !classified.isError) {
      const verdict = dedup.check(workText);
      if (verdict.duplicate) {
        const ref = dedupReference(verdict.hit);
        const refTokens = estimateTokens(ref.length);
        recordCompaction({
          toolCallId: classified.toolCallId,
          originalChars: outputChars,
          compactedChars: ref.length,
          originalTokens: outputTokens,
          compactedTokens: refTokens,
        });
        ledger.observe({
          key,
          outputTokens,
          estimatedSavedTokens: 0,
          actualSavedTokens: Math.max(0, outputTokens - refTokens),
          compacted: true,
        });
        updateFooter(ctx);
        return { content: [{ type: "text", text: ref }] };
      }
    }

    let estimatedSavedTokens = 0;
    try {
      const estimatedChars = estimateCompressedChars(commandForRule, outputChars, tool);
      estimatedSavedTokens = estimatedChars === null ? 0 : Math.max(0, outputTokens - estimateTokens(estimatedChars));
    } catch {
      // Estimation is best-effort; a failure just means no estimate.
      estimatedSavedTokens = 0;
    }

    // ACTIVE mode, step 2 — compaction decisions (errors, targeted reads,
    // small outputs) are policy and live in lib/compaction-policy.ts, applied
    // to the cleaned text. A compaction that returns the text unchanged is a
    // no-op: treat it as no compaction.
    const workClassified = workText === text ? classified : { ...classified, text: workText };
    const compacted = tryCompactToolResult(workClassified, settings.active, settings.thresholds, undefined, () => {
      compactionFailures += 1;
    });
    let compact = compacted && compacted !== workText && compacted.length < workText.length ? compacted : null;
    // ANSI-only rewrite: stripping codes is a win even without compaction.
    if (!compact && workText.length < text.length) compact = workText;

    let actualSavedTokens = 0;
    if (compact) {
      // Recoverable elision: when lines were dropped, preserve the original
      // output and point at it (best-effort). ANSI-only rewrites lose no
      // content, so they carry no pointer.
      if (compact !== workText) {
        const offloaded = writeOffloadedText(cacheDir(), classified.toolCallId, text);
        if (offloaded) compact = `${compact}\n${offloadPointer(offloaded, outputTokens)}`;
      }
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

    ledger.observe({
      key,
      outputTokens,
      estimatedSavedTokens,
      actualSavedTokens,
      compacted: compact !== null,
    });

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
      const summary = ledger.summary();
      if (summary.outputTokens === 0) {
        ctx.ui.notify("No tool output measured yet.", "info");
        return;
      }
      const lines = formatReport(summary, settings.active);
      if (compactionFailures > 0) {
        lines.push(`Note: ${compactionFailures} compaction failure(s) degraded to no-op.`);
      }
      report(ctx, "Token Savings (RTK-style)", lines);
    },
  });
}