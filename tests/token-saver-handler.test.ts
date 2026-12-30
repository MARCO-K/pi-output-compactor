import test from "node:test";
import assert from "node:assert/strict";

// The extension resolves settings from process.env at import time; force
// ACTIVE mode for this test process (node --test runs each file in its own
// process), then import the extension for real.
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
  const big = Array.from({ length: 200 }, (_, i) => `line ${i} body text;`).join("\n");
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
  const big = Array.from({ length: 200 }, (_, i) => `line ${i} body text;`).join("\n");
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