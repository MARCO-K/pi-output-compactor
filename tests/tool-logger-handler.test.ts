import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate the extension's log file: point HOME at a temp dir before import.
// os.homedir() honors $HOME on POSIX, and node --test runs each file in its
// own process, so this cannot leak into other tests.
const home = await mkdtemp(join(tmpdir(), "pi-tool-logger-test-"));
await mkdir(join(home, ".pi", "agent"), { recursive: true });
process.env.HOME = home;

const { default: toolLogger } = await import("../extensions/tool-logger.ts");
const { recordCompaction } = await import("../extensions/lib/compaction-registry.ts");
const { parseLog } = await import("../extensions/lib/tool-log.ts");
import type { ToolRecord } from "../extensions/lib/tool-log.ts";

const LOG_PATH = join(home, ".pi", "agent", "tool-log.jsonl");
const ROTATED_PATH = join(home, ".pi", "agent", "tool-log.1.jsonl");

// Stub ExtensionAPI: capture handlers, ignore commands.
const handlers: Record<string, ((event: unknown, ctx: unknown) => unknown)[]> = {};
const pi = {
  on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
    (handlers[name] ??= []).push(fn);
  },
  registerCommand: () => {},
};
toolLogger(pi as never);
const toolResult = handlers["tool_result"][0];
const modelSelect = handlers["model_select"][0];

const ctx = {
  ui: { setStatus: () => {}, notify: () => {} },
  hasUI: false,
  model: { provider: "anthropic", id: "claude-test", cost: { input: 2 } },
};
modelSelect({ model: { provider: "anthropic", id: "claude-test" } }, ctx);

function bashEvent(toolCallId: string, text: string, command = "rg foo") {
  return {
    toolName: "bash",
    toolCallId,
    input: { command },
    content: [{ type: "text", text }],
    isError: false,
  };
}

function readEvent(toolCallId: string, path: string) {
  return {
    toolName: "read",
    toolCallId,
    input: { path },
    content: [{ type: "text", text: "some file content" }],
    isError: false,
  };
}

// logTool is fire-and-forget; poll until the append lands.
async function readRecords(): Promise<ToolRecord[]> {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 25));
    try {
      return parseLog(await readFile(LOG_PATH, "utf8"));
    } catch {
      // File not created yet.
    }
  }
  return [];
}

test("handler logs original sizes when the registry holds a compaction record", async () => {
  recordCompaction({
    toolCallId: "handoff-1",
    originalChars: 4000,
    compactedChars: 1000,
    originalTokens: 1000,
    compactedTokens: 250,
  });
  toolResult(bashEvent("handoff-1", "compacted output".repeat(10)), ctx);
  const records = await readRecords();
  const rec = records.at(-1)!;
  assert.equal(rec.outputChars, 4000);
  assert.equal(rec.outputTokens, 1000);
  assert.equal(rec.compactedTokens, 250);
  assert.equal(rec.modelProvider, "anthropic");
  assert.equal(rec.modelId, "claude-test");
  assert.ok(rec.estCostUsd > 0);
});

test("handler logs raw sizes and flags large output without a registry record", async () => {
  const big = "x".repeat(10000); // ~2500 tok >= 2000 threshold
  toolResult(bashEvent("plain-1", big), ctx);
  const records = await readRecords();
  const rec = records.at(-1)!;
  assert.equal(rec.outputChars, big.length + 1); // textOfContent appends \n
  assert.ok(rec.outputTokens >= 2000);
  assert.ok(rec.wasteFlags!.some((f) => f.startsWith("large-output")));
  assert.equal(rec.compactedTokens, undefined);
});

test("handler flags re-reads on the third read of a path", async () => {
  const before = (await readRecords()).length;
  toolResult(readEvent("r-1", "src/same.ts"), ctx);
  toolResult(readEvent("r-2", "src/same.ts"), ctx);
  toolResult(readEvent("r-3", "src/same.ts"), ctx);
  const records = (await readRecords()).slice(before);
  const flags = records.at(-1)!.wasteFlags ?? [];
  assert.ok(flags.includes("re-read:3x"), `expected re-read flag, got ${flags}`);
});

// Runs last: the rotation test rewrites the log file.
test("rotates the log past the size cap (one backup generation)", async () => {
  const sentinel = JSON.stringify({ sentinel: true }) + "\n";
  await writeFile(LOG_PATH, sentinel + "y".repeat(5 * 1024 * 1024) + "\n");
  toolResult(bashEvent("rotate-1", "small"), ctx);
  // Wait for the rotation + append to land.
  let records: ToolRecord[] = [];
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 25));
    try {
      records = parseLog(await readFile(LOG_PATH, "utf8"));
      if (records.length >= 1) break;
    } catch {
      // Not written yet.
    }
  }
  const rotated = await readFile(ROTATED_PATH, "utf8");
  assert.match(rotated, /"sentinel":true/, "old content moves to the backup generation");
  assert.ok(!records.some((r) => (r as unknown as { sentinel?: boolean }).sentinel), "sentinel gone from current log");
  assert.equal(records.at(-1)!.tool, "bash");
});