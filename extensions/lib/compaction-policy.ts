// compaction-policy.ts
//
// Pure policy for what token-saver does with a tool result: how much savings a
// result is estimated to allow (report mode) and whether ACTIVE mode rewrites
// it. The policy lives in lib — not in the extension's closure — so tests hit
// the interface, not pi event fixtures.

import {
  BASH_MIN_COMPACT_CHARS,
  COMPACTABLE_BASH_KINDS,
  compactBash,
  compactFind,
  compactGrep,
  compactLs,
  compactRead,
  type CompactionThresholds,
} from "./compaction.ts";
import { ESTIMATION_RULES, classifySegment, splitSegments } from "./command-taxonomy.ts";
import type { ClassifiedToolResult } from "./tool-events.ts";

// Per-built-in-tool compression ratio for the report-mode estimate. Built-in
// tools are not bash commands, so their ratios live beside the taxonomy's
// rather than inside it.
const BUILTIN_RATIOS: Record<string, { ratio: number; minChars: number }> = {
  read: { ratio: 0.1, minChars: 120 },
  grep: { ratio: 0.25, minChars: 80 },
  find: { ratio: 0.4, minChars: 60 },
  ls: { ratio: 0.12, minChars: 80 },
};

// Report-mode estimate of compressed chars for a tool result. The estimate
// models the compactor's actual capability: only kinds compaction handles
// contribute ratios, and bash outputs below the compactor's own floor get no
// estimate at all. `potential` therefore never promises savings the
// compactor would refuse.
export function estimateCompressedChars(command: string, outputChars: number, toolName?: string): number | null {
  if (toolName && toolName !== "bash") {
    const rule = BUILTIN_RATIOS[toolName];
    if (!rule) return null;
    if (outputChars < rule.minChars) return null;
    return Math.max(rule.minChars, outputChars * rule.ratio);
  }
  const segments = splitSegments(command);
  if (segments.length === 0) return null;
  let keptFraction = 0;
  let matched = 0;
  for (const seg of segments) {
    const kind = classifySegment(seg);
    const rule = COMPACTABLE_BASH_KINDS.has(kind) ? ESTIMATION_RULES[kind] : undefined;
    if (rule) {
      keptFraction += rule.ratio;
      matched += 1;
    } else {
      keptFraction += 1;
    }
  }
  if (matched === 0) return null;
  // Below the compactor's floor, nothing would be compacted: no potential.
  if (outputChars < BASH_MIN_COMPACT_CHARS) return null;
  const avgRatio = keptFraction / segments.length;
  const floor = Math.max(20, outputChars * 0.05);
  return Math.max(floor, outputChars * avgRatio);
}

// ACTIVE-mode decision: return compacted text, or null to leave the result
// untouched. Never rewrites errors; leaves targeted reads (offset/limit) and
// outputs the compaction helpers deem too small alone.
export function compactToolResult(
  classified: ClassifiedToolResult,
  active: boolean,
  thresholds: CompactionThresholds,
): string | null {
  if (!active || classified.isError) return null;
  const { tool, text } = classified;
  switch (tool) {
    case "bash":
      return compactBash(classified.command, text, classified.isError, thresholds);
    case "read": {
      // Targeted reads are already narrowed; leave them alone.
      const targeted = classified.args.offset !== undefined || classified.args.limit !== undefined;
      if (targeted) return null;
      return compactRead(text, thresholds.readHead, thresholds.readSig);
    }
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

// Best-effort wrapper: a compaction failure degrades to "no compaction"
// instead of surfacing as an extension error on the tool result. Compaction
// is an optimization; it must never be the reason a tool result misbehaves.
// The injectable compact function exists so tests can exercise the throw path.
export function tryCompactToolResult(
  classified: ClassifiedToolResult,
  active: boolean,
  thresholds: CompactionThresholds,
  compact: typeof compactToolResult = compactToolResult,
  onThrow?: (error: unknown) => void,
): string | null {
  try {
    return compact(classified, active, thresholds);
  } catch (error) {
    onThrow?.(error);
    return null;
  }
}