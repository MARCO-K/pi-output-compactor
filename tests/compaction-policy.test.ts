import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_THRESHOLDS } from "../extensions/lib/compaction.ts";
import { compactToolResult, estimateCompressedChars, tryCompactToolResult } from "../extensions/lib/compaction-policy.ts";
import { classifyResult } from "../extensions/lib/tool-events.ts";

function bashEvent(command: string, text: string, isError = false) {
  return classifyResult({
    toolName: "bash",
    input: { command },
    content: [{ type: "text", text }],
    toolCallId: "c-bash",
    isError,
  })!;
}

function readEvent(text: string, input: Record<string, unknown> = {}) {
  return classifyResult({
    toolName: "read",
    input,
    content: [{ type: "text", text }],
    toolCallId: "c-read",
  })!;
}

// ---- estimateCompressedChars: minChars gating ----

test("estimate skips outputs below the compaction floor", () => {
  // The compactor refuses bash outputs under BASH_MIN_COMPACT_CHARS; the
  // estimate must not promise savings there.
  assert.equal(estimateCompressedChars("git status", 1199, "bash"), null);
  assert.equal(estimateCompressedChars("git log", 50, "bash"), null);
  const big = estimateCompressedChars("git status", 4000, "bash");
  assert.ok(big !== null && big < 4000);
});

test("estimate ignores kinds compaction never touches", () => {
  assert.equal(estimateCompressedChars("cat notes.txt", 5000, "bash"), null);
  assert.equal(estimateCompressedChars("docker ps", 5000, "bash"), null);
  assert.equal(estimateCompressedChars("git commit -m x", 5000, "bash"), null);
});

test("estimate returns null for unmatched commands and unknown builtins", () => {
  assert.equal(estimateCompressedChars("echo hi", 5000, "bash"), null);
  assert.equal(estimateCompressedChars("", 5000, "write"), null);
});

test("estimate gates small built-in outputs at their minChars", () => {
  assert.equal(estimateCompressedChars("read", 100, "read"), null); // read minChars 120
  assert.ok(estimateCompressedChars("read", 4000, "read") !== null);
});

test("estimate averages ratios across segments", () => {
  // git-status (ratio 0.08) + unmatched segment (ratio 1.0) → avg 0.54
  const est = estimateCompressedChars("git status && echo done", 5000, "bash");
  assert.ok(est !== null);
  assert.ok(Math.abs(est! - 2700) < 1, `expected ~2700, got ${est}`);
});

// ---- compactToolResult: the ACTIVE-mode decision ----

const bigRead = Array.from({ length: 200 }, (_, i) => `line ${i} body text;`).join("\n");

test("compactToolResult stays null when the mode is off or the result is an error", () => {
  const r = bashEvent("rg foo", "x".repeat(5000));
  assert.equal(compactToolResult(r, false, DEFAULT_THRESHOLDS), null);
  const err = bashEvent("rg foo", "x".repeat(5000), true);
  assert.equal(compactToolResult(err, true, DEFAULT_THRESHOLDS), null);
});

test("compactToolResult leaves targeted reads alone but compacts plain reads", () => {
  assert.equal(compactToolResult(readEvent(bigRead, { offset: 10 }), true, DEFAULT_THRESHOLDS), null);
  assert.equal(compactToolResult(readEvent(bigRead, { limit: 10 }), true, DEFAULT_THRESHOLDS), null);
  const out = compactToolResult(readEvent(bigRead), true, DEFAULT_THRESHOLDS);
  assert.ok(out && out.includes("signatures"));
  assert.ok(out!.length < bigRead.length);
});

test("compactToolResult compacts safe bash through the taxonomy", () => {
  const rgOut = Array.from({ length: 200 }, (_, i) => `src/a.ts:${i + 1}: ${"match ".repeat(20)}`).join("\n");
  const out = compactToolResult(bashEvent("rg -n match src", rgOut), true, DEFAULT_THRESHOLDS);
  assert.ok(out && out.length < rgOut.length);
  assert.equal(compactToolResult(bashEvent("echo hi", "x".repeat(5000)), true, DEFAULT_THRESHOLDS), null);
});

// ---- tryCompactToolResult: the best-effort guard ----

test("tryCompactToolResult delegates to compactToolResult", () => {
  const r = bashEvent("rg foo", "x".repeat(5000));
  assert.equal(tryCompactToolResult(r, false, DEFAULT_THRESHOLDS), null);
  const rgOut = Array.from({ length: 200 }, (_, i) => `src/a.ts:${i + 1}: ${"match ".repeat(20)}`).join("\n");
  const out = tryCompactToolResult(bashEvent("rg -n match src", rgOut), true, DEFAULT_THRESHOLDS);
  assert.ok(out && out.length < rgOut.length);
});

test("tryCompactToolResult degrades to null when compaction throws", () => {
  let notified = false;
  const out = tryCompactToolResult(
    bashEvent("rg foo", "x".repeat(5000)),
    true,
    DEFAULT_THRESHOLDS,
    () => {
      throw new Error("boom");
    },
    () => {
      notified = true;
    },
  );
  assert.equal(out, null);
  assert.ok(notified, "onThrow should fire so the caller can count failures");
});

test("compactToolResult compacts large ls but leaves small output untouched", () => {
  const small = classifyResult({
    toolName: "ls",
    input: {},
    content: [{ type: "text", text: "a\nb" }],
    toolCallId: "c-ls",
  })!;
  // Below the entry cap the helper returns the input unchanged; the caller
  // skips no-op rewrites, so this is safe to return as-is.
  assert.equal(compactToolResult(small, true, DEFAULT_THRESHOLDS), small.text);

  const big = Array.from({ length: 100 }, (_, i) => `-rw-r--r-- 1 m m 10 Jan 1 f${i}`).join("\n");
  const bigEv = classifyResult({
    toolName: "ls",
    input: {},
    content: [{ type: "text", text: big }],
    toolCallId: "c-ls2",
  })!;
  const out = compactToolResult(bigEv, true, DEFAULT_THRESHOLDS);
  assert.ok(out && out.length < big.length && out.includes("truncated"));
});