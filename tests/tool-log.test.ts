import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateCost,
  aggregateWaste,
  detectWaste,
  normalizeReadPath,
  parseLog,
  type ToolRecord,
} from "../extensions/lib/tool-log.ts";

function record(overrides: Partial<ToolRecord>): ToolRecord {
  return {
    ts: "2026-01-01T00:00:00.000Z",
    tool: "bash",
    args: {},
    outputChars: 0,
    outputTokens: 0,
    isError: false,
    modelProvider: "p",
    modelId: "m",
    estCostUsd: 0,
    ...overrides,
  };
}

test("parseLog skips malformed and blank lines", () => {
  const records = parseLog('{"tool":"bash"}\nnot json\n\n{"tool":"read"}\n');
  assert.equal(records.length, 2);
  assert.equal(records[0].tool, "bash");
  assert.equal(records[1].tool, "read");
});

test("aggregateWaste collects flagged entries and groups by flag base name", () => {
  const { flagged, byFlag } = aggregateWaste([
    record({ args: { command: "rg foo" }, outputTokens: 3000, wasteFlags: ["large-output:3000tok"] }),
    record({ tool: "read", args: { path: "a.ts" }, outputTokens: 100, wasteFlags: ["re-read:3x"] }),
    record({ tool: "read", args: { path: "b.ts" }, outputTokens: 250, wasteFlags: ["re-read:4x"] }),
    record({ tool: "ls", outputTokens: 10 }),
  ]);
  assert.equal(flagged.length, 3);
  assert.equal(flagged[0].desc, "rg foo");
  // Details after ":" must not fragment the grouping.
  assert.equal(byFlag.get("large-output")!.count, 1);
  assert.equal(byFlag.get("re-read")!.count, 2);
  assert.equal(byFlag.get("re-read")!.tokens, 350);
  assert.equal(byFlag.has("large-output:3000tok"), false);
});

test("aggregateCost groups by model and tool", () => {
  const cost = aggregateCost([
    record({ outputTokens: 100, estCostUsd: 0.001, compactedTokens: 25 }),
    record({ tool: "read", outputTokens: 200, estCostUsd: 0.002 }),
    record({ modelId: "other", outputTokens: 50, estCostUsd: 0 }),
  ]);
  assert.equal(cost.entryCount, 3);
  const p = cost.byModel.get("p/m")!;
  assert.equal(p.calls, 2);
  assert.equal(p.outputTokens, 300);
  assert.equal(p.compactedCalls, 1);
  assert.equal(p.byTool.get("bash")!.calls, 1);
  assert.equal(cost.byModel.get("p/other")!.calls, 1);
  assert.equal(cost.hasCost, true);
});

test("detectWaste flags large output", () => {
  const flags = detectWaste("bash", {}, 2500, "rg foo", new Map());
  assert.ok(flags.includes("large-output:2500tok"));
});

test("detectWaste flags broad scans only with non-trivial output", () => {
  assert.ok(detectWaste("bash", {}, 600, "find / -name x", new Map()).includes("broad-scan"));
  assert.ok(!detectWaste("bash", {}, 100, "find / -name x", new Map()).includes("broad-scan"));
});

test("detectWaste flags re-reads on the third read of a path", () => {
  const readCounts = new Map<string, number>();
  const args = { path: "SRC/A.ts" };
  const isReread = (f: string) => f.startsWith("re-read");
  assert.ok(!detectWaste("read", args, 100, undefined, readCounts).some(isReread));
  assert.ok(!detectWaste("read", args, 100, undefined, readCounts).some(isReread));
  const flags = detectWaste("read", args, 100, undefined, readCounts);
  assert.ok(flags.includes("re-read:3x"));
  assert.equal(readCounts.get("src/a.ts"), 3);
});

test("normalizeReadPath lowercases and strips trailing slashes", () => {
  assert.equal(normalizeReadPath("SRC\\A.ts"), "src/a.ts");
  assert.equal(normalizeReadPath("src/a/"), "src/a");
  assert.equal(normalizeReadPath(""), null);
  assert.equal(normalizeReadPath(42), null);
});