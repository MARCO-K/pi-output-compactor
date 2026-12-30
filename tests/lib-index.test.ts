import test from "node:test";
import assert from "node:assert/strict";
import * as lib from "../extensions/lib/index.ts";

// The lib index is the bundled public surface (dist/pi-output-compactor-lib.js).
// This test pins that the re-exports resolve and collide on no name.

test("lib index re-exports the module surfaces", () => {
  // compaction
  assert.equal(lib.estimateTokens(400), 100);
  assert.equal(lib.DEFAULT_THRESHOLDS.readHead, 50);
  assert.equal(lib.stripAnsi("\u001b[31mx\u001b[0m"), "x");
  // command taxonomy
  assert.equal(lib.classifyCommand("git status"), "git-status");
  assert.equal(lib.commandKey("cd /tmp && rg foo", "bash"), "rg");
  // compaction policy
  assert.equal(typeof lib.compactToolResult, "function");
  assert.equal(typeof lib.tryCompactToolResult, "function");
  assert.equal(lib.estimateCompressedChars("git status", 50, "bash"), null); // below the compaction floor
  // registry
  assert.equal(typeof lib.recordCompaction, "function");
  assert.equal(typeof lib.takeCompaction, "function");
  // settings
  assert.equal(lib.resolveSettings({}, {}).active, false);
  assert.equal(lib.THRESHOLD_KEYS.TK_READ_HEAD, "readHead");
  // savings ledger
  const ledger = new lib.SavingsLedger();
  assert.equal(ledger.summary().outputTokens, 0);
  assert.equal(lib.formatFooter(ledger.summary(), true), null);
  // tool events
  assert.equal(
    lib.classifyResult({ toolName: "write", toolCallId: "x", input: {}, content: [] }),
    null,
  );
  // tool log
  assert.equal(lib.parseLog("{}\nbad\n").length, 1);
  // report
  assert.equal(typeof lib.report, "function");
  // session dedup
  const dedup = new lib.SessionDedup();
  assert.deepEqual(dedup.check("abc"), { duplicate: false });
  assert.ok(dedup.check("abc").duplicate === false); // below the token gate
  assert.match(lib.dedupReference({ firstSeenIndex: 1, tokens: 500 }), /duplicate of result #1/);
  // output cache
  assert.match(lib.cacheFileName("a/c"), /^[0-9a-f]{16}\.txt$/);
});