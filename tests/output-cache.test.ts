import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheDir, cacheFileName, offloadPointer, writeOffloadedText } from "../extensions/lib/output-cache.ts";

test("cacheFileName is stable and free of path separators", () => {
  const name = cacheFileName("parent/child");
  assert.match(name, /^[0-9a-f]{16}\.txt$/);
  assert.equal(name, cacheFileName("parent/child"));
  assert.notEqual(name, cacheFileName("other"));
});

test("offloadPointer names the file and token count", () => {
  const line = offloadPointer("/tmp/x/abc.txt", 2500);
  assert.match(line, /full original output \(~2,500 tok\) saved to \/tmp\/x\/abc\.txt/);
});

test("cacheDir sits in the agent directory", () => {
  assert.match(cacheDir(), /\.pi[/\\]agent[/\\]tool-output-cache$/);
});

test("writeOffloadedText writes the original and prunes past the cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "output-cache-test-"));
  const first = writeOffloadedText(dir, "call-1", "a".repeat(100), 250)!;
  const second = writeOffloadedText(dir, "call-2", "b".repeat(100), 250)!;
  assert.ok(first && second);
  assert.equal(await readFile(first, "utf8"), "a".repeat(100));
  // Cap is 250 bytes: writing the third file must evict the oldest.
  await new Promise((r) => setTimeout(r, 20)); // distinct mtimes
  const third = writeOffloadedText(dir, "call-3", "c".repeat(100), 250)!;
  const names = await readdir(dir);
  assert.ok(names.includes(cacheFileName("call-3")), "newest kept");
  assert.ok(!names.includes(cacheFileName("call-1")), "oldest pruned past cap");
  assert.equal(await readFile(third, "utf8"), "c".repeat(100));
});

test("writeOffloadedText returns null on failure instead of throwing", async () => {
  // A file where a directory must be forces mkdirSync to fail.
  const dir = await mkdtemp(join(tmpdir(), "output-cache-fail-"));
  const blocker = join(dir, "blocked");
  await writeFile(blocker, "not a directory", "utf8");
  const result = writeOffloadedText(join(blocker, "sub"), "call-1", "text");
  assert.equal(result, null);
});