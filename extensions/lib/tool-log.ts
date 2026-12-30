// tool-log.ts
//
// Tool Log module: the record shape, parsing, aggregation, and waste
// detection for ~/.pi/agent/tool-log.jsonl. Pure — no disk access and no
// hidden state; callers own the file handle and the session read counters.

import { splitSegments, isBroadScan } from "./command-taxonomy.ts";

export interface ToolRecord {
  ts: string;
  tool: string;
  args: Record<string, unknown>;
  outputChars: number;
  outputTokens: number;
  compactedTokens?: number;
  isError: boolean;
  modelProvider: string;
  modelId: string;
  estCostUsd: number;
  wasteFlags?: string[];
}

/** Allowlist the args we persist; everything else is dropped. */
export function jsonSafe(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>)) {
      if (k === "command" || k === "path" || k === "pattern" || k === "glob" || k === "offset" || k === "limit" || k === "exclude" || k === "base" || k === "tool" || k === "verbatim") {
        o[k] = jsonSafe((v as Record<string, unknown>)[k]);
      }
    }
    return o;
  }
  return null;
}

/** Parse JSONL log text, skipping malformed lines. */
export function parseLog(raw: string): ToolRecord[] {
  const records: ToolRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as ToolRecord);
    } catch {
      // Skip malformed lines.
    }
  }
  return records;
}

// ---- Wasteful-pattern detection ----
// Flags re-reads, broad scans, and commands that dump large output. Callers
// own the readCounts map (per session) and pass it in, so no hidden state.

const LARGE_OUTPUT_TOKENS = 2000;

export function normalizeReadPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  // Normalize to a stable key: lowercase, strip trailing slashes.
  return raw.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "") || null;
}

export function detectWaste(
  tool: string,
  args: Record<string, unknown>,
  outputTokens: number,
  command: string | undefined,
  readCounts: Map<string, number>,
): string[] {
  const flags: string[] = [];

  if (outputTokens >= LARGE_OUTPUT_TOKENS) {
    flags.push(`large-output:${outputTokens}tok`);
  }

  if (tool === "bash" && command) {
    // Broad/recursive scans that dump lots of output. Only inspect the leading
    // command of each pipeline/list segment so `ls foo; find /bar | head`
    // doesn't match a benign wrapper, and require non-trivial output to cut
    // false positives. Classification comes from the command taxonomy.
    const broadSegment = splitSegmentsForWaste(command);
    if (broadSegment && outputTokens >= 500) {
      flags.push("broad-scan");
    }

    // Recursive searches that walk dependency/build trees.
    if (/(^|[\s;&|])(rg|ripgrep|grep\s+-[a-zA-Z]*[rR])\b[^\n]*(node_modules|\/usr\/lib\/node_modules)/.test(command)) {
      flags.push("node-modules-scan");
    }

    // `gh --json` without field filtering dumps the full payload per PR/issue.
    if (/\bgh\b[^\n]*--json\b/.test(command) && !/--jq\b|--template\b/.test(command)) {
      flags.push("gh-json-unfiltered");
    }

    // Shell loops that fan out over many items (e.g. 20 PRs) and dump output.
    if (/\bfor\s+\w+\s+in\b[^\n]*;\s*do\b/.test(command) && outputTokens >= 1000) {
      flags.push("shell-loop");
    }
  }

  if (tool === "read") {
    const path = normalizeReadPath(args.path);
    if (path) {
      const n = readCounts.get(path) ?? 0;
      readCounts.set(path, n + 1);
      if (n + 1 >= 3) {
        flags.push(`re-read:${n + 1}x`);
      }
    }
  }

  return flags;
}

function splitSegmentsForWaste(command: string): boolean {
  return splitSegments(command).some(isBroadScan);
}

export interface WasteEntry {
  ts: string;
  tool: string;
  flags: string[];
  tokens: number;
  desc: string;
}

export interface WasteAggregate {
  flagged: WasteEntry[];
  /** Token totals grouped by the flag's base name (before ":"), so
   * large-output:5120tok and large-output:3308tok aggregate into one row. */
  byFlag: Map<string, { count: number; tokens: number }>;
}

function baseFlag(flag: string): string {
  return flag.split(":")[0];
}

/** Collect waste-flagged records and group token totals by flag. */
export function aggregateWaste(records: ToolRecord[]): WasteAggregate {
  const flagged: WasteEntry[] = [];
  for (const rec of records) {
    if (!rec.wasteFlags || rec.wasteFlags.length === 0) continue;
    const args = rec.args ?? {};
    const desc =
      rec.tool === "bash" && typeof args.command === "string"
        ? args.command.slice(0, 100)
        : typeof args.path === "string"
          ? args.path
          : rec.tool ?? "?";
    flagged.push({
      ts: rec.ts ?? "?",
      tool: rec.tool ?? "?",
      flags: rec.wasteFlags,
      tokens: rec.outputTokens ?? 0,
      desc,
    });
  }

  const byFlag = new Map<string, { count: number; tokens: number }>();
  for (const f of flagged) {
    for (const flag of f.flags) {
      const key = baseFlag(flag);
      const agg = byFlag.get(key) ?? { count: 0, tokens: 0 };
      agg.count += 1;
      agg.tokens += f.tokens;
      byFlag.set(key, agg);
    }
  }

  return { flagged, byFlag };
}

export interface ToolAgg {
  calls: number;
  tokens: number;
}

export interface ModelAgg {
  calls: number;
  outputTokens: number;
  cost: number;
  compactedTokens: number;
  compactedCalls: number;
  byTool: Map<string, ToolAgg>;
}

export interface CostAggregate {
  entryCount: number;
  byModel: Map<string, ModelAgg>;
  /** True when at least one record carries non-zero estimated cost. */
  hasCost: boolean;
}

/** Aggregate records by model (and by tool within each model). */
export function aggregateCost(records: ToolRecord[]): CostAggregate {
  const byModel = new Map<string, ModelAgg>();
  for (const rec of records) {
    const key = `${rec.modelProvider}/${rec.modelId}`;
    const m = byModel.get(key) ?? {
      calls: 0,
      outputTokens: 0,
      cost: 0,
      compactedTokens: 0,
      compactedCalls: 0,
      byTool: new Map(),
    };
    m.calls += 1;
    m.outputTokens += rec.outputTokens || 0;
    if (rec.compactedTokens !== undefined) {
      m.compactedTokens += rec.compactedTokens;
      m.compactedCalls += 1;
    }
    m.cost += rec.estCostUsd || 0;
    const t = m.byTool.get(rec.tool) ?? { calls: 0, tokens: 0 };
    t.calls += 1;
    t.tokens += rec.outputTokens || 0;
    m.byTool.set(rec.tool, t);
    byModel.set(key, m);
  }

  const hasCost = [...byModel.values()].some((m) => m.cost > 0);
  return { entryCount: records.length, byModel, hasCost };
}