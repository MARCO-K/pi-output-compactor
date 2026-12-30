// compaction-registry.ts
//
// Cross-extension handoff between token-saver-report.ts (which rewrites tool
// results in ACTIVE mode) and tool-logger.ts (which logs what the model saw).
// token-saver records the original/compacted sizes keyed by toolCallId before
// returning the patch; tool-logger consumes the record so waste detection and
// token accounting still use the original output size.
//
// Uses a globalThis symbol so both extensions share one registry even if they
// are loaded from different module paths.

export interface CompactionRecord {
  toolCallId: string;
  originalChars: number;
  compactedChars: number;
  originalTokens: number;
  compactedTokens: number;
  ts: number;
}

const REGISTRY_KEY = Symbol.for("pi.tokenSaver.compactions.v1");
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 200;

function getMap(): Map<string, CompactionRecord> {
  const g = globalThis as unknown as Record<symbol, Map<string, CompactionRecord> | undefined>;
  let map = g[REGISTRY_KEY];
  if (!map) {
    map = new Map();
    g[REGISTRY_KEY] = map;
  }
  return map;
}

function prune(map: Map<string, CompactionRecord>): void {
  const now = Date.now();
  for (const [id, rec] of map) {
    if (now - rec.ts > MAX_AGE_MS) map.delete(id);
  }
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function recordCompaction(rec: Omit<CompactionRecord, "ts">): void {
  const map = getMap();
  prune(map);
  map.set(rec.toolCallId, { ...rec, ts: Date.now() });
}

export function takeCompaction(toolCallId: string | undefined): CompactionRecord | undefined {
  if (!toolCallId) return undefined;
  const map = getMap();
  prune(map);
  const rec = map.get(toolCallId);
  if (rec) map.delete(toolCallId);
  return rec;
}
