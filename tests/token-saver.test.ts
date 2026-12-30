import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPACTABLE_BASH_KINDS,
  compactBash,
  compactFind,
  compactGrep,
  compactLs,
  compactRead,
  compactTestOutput,
  estimateTokens,
  stripAnsi,
} from "../extensions/lib/compaction.ts";
import { recordCompaction, takeCompaction } from "../extensions/lib/compaction-registry.ts";

test("compactRead keeps head, filters imports from signatures, reports omitted ranges", () => {
  const lines: string[] = [];
  for (let i = 1; i <= 120; i++) lines.push(`  line ${i} body;`);
  lines[0] = "import { foo } from './foo';";
  lines[60] = "export function target(a: number) {";
  lines[61] = "export function target(a: number) {"; // duplicate signature
  lines[70] = "import { bar } from './bar';";
  lines[90] = "class Widget {";
  const out = compactRead(lines.join("\n"), 50, 60);
  assert.match(out, /# read: 120 lines total/);
  assert.match(out, /export function target/);
  assert.match(out, /class Widget/);
  assert.match(out, /truncated: \d+ lines omitted \(\d+(?:-\d+)?(?:, \d+(?:-\d+)?)*\)/);
  // Imports are not repeated in the signature section.
  const sigSection = out.slice(out.indexOf("# --- signatures"));
  assert.doesNotMatch(sigSection, /^import /m);
  // Deduplicated signature.
  assert.equal(sigSection.match(/export function target/g)?.length, 1);
});

test("compactRead leaves small files untouched", () => {
  const text = "a\nb\nc";
  assert.equal(compactRead(text, 50, 60), text);
});

test("compactGrep caps per-file, global files, and total matches", () => {
  const lines: string[] = [];
  for (let f = 1; f <= 30; f++) {
    for (let i = 1; i <= 10; i++) {
      lines.push(`src/file${f}.ts:${i}: const value = ${i}; ${"x".repeat(200)}`);
    }
  }
  const out = compactGrep(lines.join("\n"), 5, 80, 4, 12);
  const fileHeaders = out.match(/^## /gm) ?? [];
  assert.ok(fileHeaders.length <= 4, `expected <=4 files, got ${fileHeaders.length}`);
  assert.match(out, /more in src\/file/);
  assert.match(out, /more files with \d+ matches omitted/);
  assert.ok(out.split("\n").every((l) => l.length <= 250));
});

test("compactGrep handles ungrouped output", () => {
  const lines = Array.from({ length: 200 }, (_, i) => `match line ${i} ${"y".repeat(100)}`);
  const out = compactGrep(lines.join("\n"), 15, 40, 20, 20);
  assert.match(out, /more matches omitted/);
});

test("compactFind keeps paths for moderate results and groups large ones", () => {
  const small = Array.from({ length: 30 }, (_, i) => `src/dir${i}/file.ts`).join("\n");
  assert.equal(compactFind(small, 50), small);
  const large = Array.from({ length: 200 }, (_, i) => `src/mod${i % 5}/file${i}.ts`).join("\n");
  const out = compactFind(large, 50);
  assert.match(out, /find: 200 results grouped by directory/);
  assert.match(out, /src\/mod0\s+\(40\)/);
});

test("compactLs detects dirs from ls -la and caps entries", () => {
  const lines = ["total 12"];
  for (let i = 0; i < 100; i++) {
    lines.push(`drwxr-xr-x 2 marco marco 4096 Jan 1 00:00 dir${i}`);
    lines.push(`-rw-r--r-- 1 marco marco  100 Jan 1 00:00 file${i}`);
  }
  const out = compactLs(lines.join("\n"), 20);
  assert.match(out, /Dirs: 100, files: 100/);
  assert.match(out, /truncated/);
});

test("compactBash compacts safe commands and preserves exit tail", () => {
  const rgOut = Array.from({ length: 200 }, (_, i) => `src/a.ts:${i + 1}: ${"match ".repeat(20)}`).join("\n") + "\nCommand exited with code 1";
  const out = compactBash("rg -n match src", rgOut, false);
  assert.ok(out && out.length < rgOut.length);
  assert.match(out!, /preserved error\/exit lines/);
  assert.match(out!, /Command exited with code 1/);
});

test("compactBash skips errors, small outputs, and unknown commands", () => {
  const big = "x".repeat(5000);
  assert.equal(compactBash("rg foo", big, true), null);
  assert.equal(compactBash("rg foo", "short", false), null);
  assert.equal(compactBash("echo hi", big, false), null);
});

test("COMPACTABLE_BASH_KINDS mirrors compactBash's dispatch", () => {
  const bigLines = Array.from({ length: 300 }, (_, i) => `line ${i} content`).join("\n");
  const samples: Record<string, [string, string]> = {
    grep: ["rg -n match src", Array.from({ length: 200 }, (_, i) => `src/a.ts:${i + 1}: ${"match ".repeat(20)}`).join("\n")],
    find: ["find . -name x", Array.from({ length: 80 }, (_, i) => `src/dir${i % 4}/file${i}.ts`).join("\n")],
    ls: ["ls -la", Array.from({ length: 100 }, (_, i) => `-rw-r--r-- 1 m m 10 Jan 1 f${i}`).join("\n")],
    tree: ["tree", bigLines],
    "git-status": ["git status", bigLines],
    "git-diff": ["git diff", bigLines],
    "git-log": ["git log", bigLines],
    test: ["npm test", `${bigLines}\nFAIL x\nAssertionError: boom`],
  };
  for (const kind of COMPACTABLE_BASH_KINDS) {
    const [cmd, text] = samples[kind];
    assert.ok(compactBash(cmd, text, false) !== null, `kind ${kind} should compact`);
  }
  // Kinds outside the set are never compacted, whatever their size.
  assert.equal(compactBash("cat notes.txt", bigLines, false), null);
  assert.equal(compactBash("docker ps", bigLines, false), null);
  assert.equal(compactBash("git commit -m x", bigLines, false), null);
});

test("compactBash handles test runner output", () => {
  const lines: string[] = [];
  for (let i = 0; i < 500; i++) lines.push(`  ✓ test case ${i} passed`);
  lines.push("  3 failing");
  lines.push("  AssertionError: expected 1 to equal 2");
  lines.push("  tests 500, pass 497, fail 3");
  const out = compactBash("npx mocha tests", lines.join("\n"), false);
  assert.ok(out && out.length < lines.join("\n").length);
  assert.match(out!, /AssertionError/);
  assert.match(out!, /tests 500, pass 497, fail 3/);
});

test("compactBash handles git status with head/tail", () => {
  const text = Array.from({ length: 300 }, (_, i) => `modified: file${i}.ts`).join("\n");
  const out = compactBash("git status", text, false);
  assert.ok(out && out.length < text.length);
  assert.match(out!, /git status: 300 lines total/);
});

test("compactTestOutput keeps failures and summary", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  lines.push("FAIL src/foo.test.ts");
  lines.push("Tests: 1 failed, 9 passed");
  const out = compactTestOutput(lines.join("\n"));
  assert.match(out, /FAIL src\/foo\.test\.ts/);
  assert.match(out, /Tests: 1 failed, 9 passed/);
  assert.match(out, /lines omitted/);
});

test("compactTestOutput collapses runs of similar lines", () => {
  const lines: string[] = [];
  for (let i = 0; i < 300; i++) lines.push(`  ✓ test case ${i} passed`);
  lines.push("  1 failing");
  lines.push("  tests 300, pass 299, fail 1");
  const out = compactTestOutput(lines.join("\n"));
  assert.match(out, /similar lines omitted \(\d+x "/);
  // Each collapsed run keeps only its first line (the maxLines cap can leave
  // two runs); the count notes quote the template without digits.
  const passLines = out.split("\n").filter((l) => /test case \d+ passed/.test(l)).length;
  assert.ok(passLines <= 2, `expected collapsed runs, got ${passLines} pass lines`);
  assert.ok(out.split("\n").length < 12, `expected heavy compression, got ${out.split("\n").length} lines`);
  assert.match(out, /1 failing/);
  assert.match(out, /tests 300, pass 299, fail 1/);
});

test("compactTestOutput leaves short runs alone", () => {
  const lines = [
    "  ✓ test case 1 passed",
    "  ✓ test case 2 passed",
    "  ✓ test case 3 passed",
    "FAIL one",
    "Tests: 1 failed, 3 passed",
  ];
  const out = compactTestOutput(lines.join("\n"));
  assert.ok(!out.includes("similar lines omitted"));
  assert.match(out, /✓ test case 1 passed/);
  assert.match(out, /✓ test case 3 passed/);
});

test("compaction registry records and consumes by toolCallId", () => {
  recordCompaction({
    toolCallId: "call-1",
    originalChars: 4000,
    compactedChars: 1000,
    originalTokens: 1000,
    compactedTokens: 250,
  });
  const rec = takeCompaction("call-1");
  assert.ok(rec);
  assert.equal(rec!.originalTokens, 1000);
  assert.equal(rec!.compactedTokens, 250);
  assert.equal(takeCompaction("call-1"), undefined);
  assert.equal(takeCompaction(undefined), undefined);
});

test("estimateTokens rounds chars/4", () => {
  assert.equal(estimateTokens(400), 100);
  assert.equal(estimateTokens(0), 0);
});

test("stripAnsi removes colors and cursor codes", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
  assert.equal(stripAnsi("\u001b[1;32m✓\u001b[0m passed"), "✓ passed");
  assert.equal(stripAnsi("\u001b[2J\u001b[H"), "");
  assert.equal(stripAnsi("plain text"), "plain text");
  assert.equal(stripAnsi(stripAnsi("\u001b[31mx\u001b[0m")), "x"); // idempotent
});
