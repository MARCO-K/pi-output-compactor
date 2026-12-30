import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The extension resolves settings from process.env at import time; force
// ACTIVE mode for this test process (node --test runs each file in its own
// process), and isolate HOME so the settings file and the output cache land
// in a temp dir instead of the real agent directory.
const home = await mkdtemp(join(tmpdir(), "pi-token-saver-test-"));
await mkdir(join(home, ".pi", "agent"), { recursive: true });
process.env.HOME = home;
process.env.TK_ACTIVE = "1";
const { default: tokenSaver } = await import("../extensions/token-saver-report.ts");

// Stub ExtensionAPI: capture the tool_result handler, ignore commands.
const toolResultHandlers: ((event: unknown, ctx: unknown) => unknown)[] = [];
const pi = {
  on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
    if (name === "tool_result") toolResultHandlers.push(fn);
  },
  registerCommand: () => {},
};
tokenSaver(pi as never);

const ctx = {
  ui: {
    notify: () => {},
    setWidget: () => {},
    setStatus: () => {},
  },
  hasUI: false,
};

test("extension registers exactly one tool_result handler", () => {
  assert.equal(toolResultHandlers.length, 1);
});

// Regression: the handler crashed with "Assignment to constant variable"
// whenever ACTIVE mode produced a no-op compaction (helper returned the text
// unchanged, e.g. small read/ls output).
test("tool_result survives no-op compaction (small read in ACTIVE mode)", () => {
  const event = {
    toolName: "read",
    toolCallId: "t-noop",
    input: { path: "a.ts" },
    content: [{ type: "text", text: "small file\ncontent" }],
    isError: false,
  };
  const result = toolResultHandlers[0](event, ctx);
  assert.equal(result, undefined); // no rewrite for no-op compaction
});

test("tool_result rewrites large read results in ACTIVE mode", () => {
  const big = "unique-large-read-marker\n" + Array.from({ length: 200 }, (_, i) => `line ${i} body text;`).join("\n");
  const event = {
    toolName: "read",
    toolCallId: "t-big",
    input: { path: "big.ts" },
    content: [{ type: "text", text: big }],
    isError: false,
  };
  const result = toolResultHandlers[0](event, ctx) as { content: { type: string; text: string }[] } | undefined;
  assert.ok(result, "expected a content patch");
  assert.ok(result!.content[0].text.length < big.length);
  assert.match(result!.content[0].text, /lines total/);
});

test("tool_result leaves targeted reads untouched in ACTIVE mode", () => {
  const big = "unique-targeted-read-marker\n" + Array.from({ length: 200 }, (_, i) => `line ${i} body text;`).join("\n");
  const event = {
    toolName: "read",
    toolCallId: "t-targeted",
    input: { path: "big.ts", offset: 10 },
    content: [{ type: "text", text: big }],
    isError: false,
  };
  assert.equal(toolResultHandlers[0](event, ctx), undefined);
});

test("tool_result ignores unsupported tools", () => {
  const event = {
    toolName: "write",
    toolCallId: "t-write",
    input: { path: "a.ts" },
    content: [{ type: "text", text: "x" }],
    isError: false,
  };
  assert.equal(toolResultHandlers[0](event, ctx), undefined);
});

test("duplicate tool output becomes a session reference, then releases", () => {
  const text = "dedup scenario content ".repeat(20); // ~520 chars, above the 100-tok gate
  let n = 0;
  const ev = () => ({
    toolName: "bash",
    toolCallId: `dedup-${++n}`,
    input: { command: "cat f.txt" },
    content: [{ type: "text", text }],
    isError: false,
  });
  // First occurrence: recorded, no compaction (cat is not compactable).
  assert.equal(toolResultHandlers[0](ev(), ctx), undefined);
  // Second: an exact repeat becomes a reference.
  const second = toolResultHandlers[0](ev(), ctx) as { content: { text: string }[] } | undefined;
  assert.ok(second?.content[0].text.includes("duplicate of result #"));
  assert.ok(second.content[0].text.includes("from this session"));
  // Third: released — the full content passes through untouched.
  assert.equal(toolResultHandlers[0](ev(), ctx), undefined);
});

test("compaction offloads the original output and points at it", () => {
  const big = "unique-offload-marker\n" + Array.from({ length: 200 }, (_, i) => `line ${i} body text;`).join("\n");
  const event = {
    toolName: "read",
    toolCallId: "offload-1",
    input: { path: "big.ts" },
    content: [{ type: "text", text: big }],
    isError: false,
  };
  const result = toolResultHandlers[0](event, ctx) as { content: { text: string }[] } | undefined;
  assert.ok(result, "expected a content patch");
  const text = result!.content[0].text;
  assert.match(text, /full original output \(~[\d,]+ tok\) saved to \S+ —/);
  const cachePath = text.match(/saved to (\S+) —/)![1];
  // The cache holds the delivered text (textOfContent appends a newline per
  // block) — what the model would have seen in full.
  assert.equal(readFileSync(cachePath, "utf8"), big + "\n");
});

test("compacted output is free of ANSI codes", () => {
  const esc = "\u001b[";
  const rgOut = Array.from(
    { length: 200 },
    (_, i) => `src/a.ts:${i + 1}: ${esc}31m${"match ".repeat(20)}${esc}0m`,
  ).join("\n");
  const event = {
    toolName: "bash",
    toolCallId: "ansi-1",
    input: { command: "rg -n match src" },
    content: [{ type: "text", text: rgOut }],
    isError: false,
  };
  const result = toolResultHandlers[0](event, ctx) as { content: { text: string }[] } | undefined;
  assert.ok(result, "expected a content patch");
  assert.ok(!result!.content[0].text.includes("\u001b"), "no escape codes survive");
  assert.match(result!.content[0].text, /matches\)/);
});

test("ANSI-only rewrite when compaction does not apply", () => {
  // Under every compaction floor, but colored: stripping alone earns the rewrite.
  const colored = "\u001b[33mwarning: something\u001b[0m\n".repeat(10);
  const event = {
    toolName: "bash",
    toolCallId: "ansi-2",
    input: { command: "head notes.txt" },
    content: [{ type: "text", text: colored }],
    isError: false,
  };
  const result = toolResultHandlers[0](event, ctx) as { content: { text: string }[] } | undefined;
  assert.ok(result, "expected a stripped rewrite");
  const text = result!.content[0].text;
  assert.ok(!text.includes("\u001b"), "escape codes stripped");
  assert.match(text, /warning: something/);
  assert.ok(!text.includes("saved to"), "no offload pointer for content-preserving rewrites");
});