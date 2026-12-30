// tool-logger.ts
//
// Combo extension: (1) tool-call logger, (2) model-info status widget.
//
// Lineage: part of the holocen/pi-token-trimmer family of slim pi
// extensions (MIT, by @holocen) — https://github.com/holocen/pi-token-trimmer
//
//  1) Tool-call logger: appends a JSON line to ~/.pi/agent/tool-log.jsonl for
//     every bash/read/grep/find/ls tool execution, capturing tool, args, output
//     size, estimated tokens, estimated cost, and the active model. Read-only;
//     does not modify any tool result. Record shape, parsing, aggregation, and
//     waste detection live in lib/tool-log.ts (pure); this file owns the file
//     handle and the per-session state.
//  2) Model widget: shows the active provider/model in the status bar, updated
//     on model_select.
//
// Token estimate uses chars / 4 (approximate). Cost is estimated from the
// active model's cost metadata when available; otherwise 0. This is for
// attribution, not exact billing.
//
// Install: place in ~/.pi/agent/extensions/ and run /reload.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFile, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { takeCompaction } from "./lib/compaction-registry.ts";
import { classifyResult } from "./lib/tool-events.ts";
import {
  aggregateCost,
  aggregateWaste,
  detectWaste,
  jsonSafe,
  parseLog,
  type ToolRecord,
} from "./lib/tool-log.ts";
import { report } from "./lib/report.ts";

const LOG_FILE = join(homedir(), ".pi", "agent", "tool-log.jsonl");
// One backup generation: past the cap, the current log moves to .1.jsonl
// (overwriting the previous backup) and starts fresh. Report commands read
// the current file only.
const LOG_ROTATED_FILE = join(homedir(), ".pi", "agent", "tool-log.1.jsonl");
const LOG_MAX_BYTES = 5 * 1024 * 1024;

// Track the active model so tool entries carry the model that ran them.
let activeProvider = "unknown";
let activeModel = "unknown";

async function rotateLogIfNeeded(): Promise<void> {
  try {
    const st = await stat(LOG_FILE);
    if (st.size > LOG_MAX_BYTES) await rename(LOG_FILE, LOG_ROTATED_FILE);
  } catch {
    // No log yet, or rotation failed: appending proceeds anyway.
  }
}

async function logTool(record: ToolRecord): Promise<void> {
  try {
    await rotateLogIfNeeded();
    await appendFile(LOG_FILE, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // Best-effort; never block tool execution on a logging failure.
  }
}

// Read the whole tool log, or notify and return null when it doesn't exist.
async function readLogOrNotify(ctx: { ui: { notify: (message: string, level?: string) => void } }): Promise<string | null> {
  try {
    return await readFile(LOG_FILE, "utf8");
  } catch {
    ctx.ui.notify(`No tool log yet at ${LOG_FILE}`, "info");
    return null;
  }
}

export default function (pi: ExtensionAPI) {
  // ---- (2) model-info widget ----
  const updateStatus = (ctx: { ui: { setStatus: (k: string, v: string) => void } }) => {
    try {
      ctx.ui.setStatus("model", `${activeProvider}/${activeModel}`);
    } catch {
      // no-op if status API unavailable
    }
  };

  pi.on("model_select", (event, ctx) => {
    activeProvider = event.model?.provider ?? "unknown";
    activeModel = event.model?.id ?? "unknown";
    updateStatus(ctx);
  });

  // ---- (1) tool-call logger ----
  // Per-session re-read counters, injected into detectWaste (no hidden state).
  const readCounts = new Map<string, number>();

  pi.on("session_start", (_event, ctx) => {
    // Reflect the model set at startup (model_select may fire before session_start).
    activeProvider = ctx.model?.provider ?? activeProvider;
    activeModel = ctx.model?.id ?? activeModel;
    // Reset per-session re-read counters so they don't leak across sessions.
    readCounts.clear();
    updateStatus(ctx);
  });

  // Log one record per completed tool result (no separate tool_call stub, which
  // previously doubled bash call counts with zero-output rows).
  pi.on("tool_result", (event, ctx) => {
    const classified = classifyResult(event);
    if (!classified) return;
    const { tool } = classified;
    const args = jsonSafe(classified.args) as Record<string, unknown>;

    const rawOutputChars = classified.text.length;
    const rawOutputTokens = classified.outputTokens;

    // In token-saver ACTIVE mode the content we receive may already be
    // compacted. The compaction registry carries the original size so waste
    // detection and token accounting still reflect what the tool produced.
    const compaction = takeCompaction(classified.toolCallId);
    const outputChars = compaction?.originalChars ?? rawOutputChars;
    const outputTokens = compaction?.originalTokens ?? rawOutputTokens;
    const compactedTokens = compaction?.compactedTokens;

    // Estimated input cost from the active model's cost metadata (per 1M tokens).
    let inputPerM = 0;
    try {
      inputPerM = ctx.model?.cost?.input ?? 0;
    } catch {
      inputPerM = 0;
    }
    const estCostUsd = (outputTokens / 1_000_000) * inputPerM;

    // Detect wasteful patterns.
    const commandStr = tool === "bash" && classified.command ? classified.command : undefined;
    const wasteFlags = detectWaste(tool, args, outputTokens, commandStr, readCounts);

    const rec: ToolRecord = {
      ts: new Date().toISOString(),
      tool,
      args,
      outputChars,
      outputTokens,
      ...(compactedTokens !== undefined ? { compactedTokens } : {}),
      isError: classified.isError,
      modelProvider: activeProvider,
      modelId: activeModel,
      estCostUsd,
      wasteFlags: wasteFlags.length > 0 ? wasteFlags : undefined,
    };
    void logTool(rec);
  });

  // Command to show the log path.
  pi.registerCommand("tk-log", {
    description: "Show the tool-call log path",
    handler: async (_args, ctx) => {
      ctx.ui.notify(`Tool log: ${LOG_FILE}`, "info");
    },
  });

  // /tk-waste: list all waste-flagged tool entries from the log.
  pi.registerCommand("tk-waste", {
    description: "List waste-flagged tool calls (re-reads, broad scans, unfiltered JSON, large output)",
    handler: async (_args, ctx) => {
      const raw = await readLogOrNotify(ctx);
      if (raw === null) return;

      const { flagged, byFlag } = aggregateWaste(parseLog(raw));

      if (flagged.length === 0) {
        ctx.ui.notify("No waste-flagged tool calls found in the log.", "info");
        return;
      }

      const out: string[] = [];
      out.push(`Waste-flagged entries: ${flagged.length}`);
      out.push("");
      out.push("By flag:");
      const flagsSorted = [...byFlag.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
      for (const [flag, agg] of flagsSorted) {
        out.push(`  ${flag}: x${agg.count}  ~${agg.tokens.toLocaleString()} tok`);
      }
      out.push("");
      out.push("Entries (newest first):");
      flagged.sort((a, b) => (a.ts < b.ts ? 1 : -1));
      for (const f of flagged.slice(0, 30)) {
        out.push(`  [${f.flags.join(",")}] ${f.tool}: ${f.desc}  (~${f.tokens.toLocaleString()} tok)`);
      }
      if (flagged.length > 30) out.push(`  ... +${flagged.length - 30} more`);

      report(ctx, "Waste-Flagged Tool Calls", out);
    },
  });

  // /tk-cost: aggregate the log by model and by tool.
  pi.registerCommand("tk-cost", {
    description: "Aggregate tool-log cost/tokens by model",
    handler: async (_args, ctx) => {
      const raw = await readLogOrNotify(ctx);
      if (raw === null) return;

      const { entryCount, byModel, hasCost } = aggregateCost(parseLog(raw));
      if (entryCount === 0) {
        ctx.ui.notify(`Tool log is empty: ${LOG_FILE}`, "info");
        return;
      }

      const linesOut: string[] = [];
      linesOut.push(`Entries: ${entryCount}`);
      linesOut.push("");

      const sorted = [...byModel.entries()].sort((a, b) => b[1].outputTokens - a[1].outputTokens);
      for (const [model, m] of sorted) {
        linesOut.push(`## ${model}`);
        const costStr = hasCost && m.cost > 0 ? `$${m.cost.toFixed(6)}` : "n/a";
        linesOut.push(`  calls: ${m.calls}   output tokens: ${m.outputTokens.toLocaleString()}   est cost: ${costStr}`);
        if (m.compactedCalls > 0) {
          linesOut.push(`  compacted: ${m.compactedCalls} calls -> ${m.compactedTokens.toLocaleString()} tok (saved ${(m.outputTokens - m.compactedTokens).toLocaleString()})`);
        }
        const tools = [...m.byTool.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
        for (const [tool, t] of tools) {
          linesOut.push(`    ${tool}: x${t.calls}  ${t.tokens.toLocaleString()} tok`);
        }
        linesOut.push("");
      }

      if (!hasCost) {
        linesOut.push("Note: no cost metadata for these models; est cost unavailable (shown as n/a).");
      } else {
        linesOut.push("Note: est cost uses each model's input cost metadata x output tokens (chars/4). Attribution, not billing.");
      }

      report(ctx, "Tool Log Cost by Model", linesOut);
    },
  });
}