import test from "node:test";
import assert from "node:assert/strict";
import { MIN_DEDUP_TOKENS, SessionDedup, dedupReference } from "../extensions/lib/session-dedup.ts";

const bigText = "x".repeat(MIN_DEDUP_TOKENS * 4); // comfortably above the gate

test("first sight records, second sight duplicates with index and tokens", () => {
  const dedup = new SessionDedup();
  assert.deepEqual(dedup.check(bigText), { duplicate: false });
  const verdict = dedup.check(bigText);
  assert.ok(verdict.duplicate);
  assert.equal(verdict.hit.firstSeenIndex, 1);
  assert.equal(verdict.hit.tokens, MIN_DEDUP_TOKENS); // 400 chars / 4
});

test("indices count recorded results, not duplicates", () => {
  const dedup = new SessionDedup();
  const one = "one ".repeat(MIN_DEDUP_TOKENS);
  const two = "two ".repeat(MIN_DEDUP_TOKENS);
  dedup.check(one);
  dedup.check(two);
  const verdict = dedup.check(one);
  assert.ok(verdict.duplicate);
  assert.equal(verdict.hit.firstSeenIndex, 1);
  const verdict2 = dedup.check(two);
  assert.ok(verdict2.duplicate);
  assert.equal(verdict2.hit.firstSeenIndex, 2);
});

test("a referenced duplicate is released: the next occurrence comes back in full", () => {
  const dedup = new SessionDedup();
  dedup.check(bigText);
  assert.ok(dedup.check(bigText).duplicate); // referenced
  assert.deepEqual(dedup.check(bigText), { duplicate: false }); // released
  assert.deepEqual(dedup.check(bigText), { duplicate: false }); // stays released
});

test("below the token gate, duplicates are not referenced and do not consume", () => {
  const dedup = new SessionDedup();
  const small = "tiny";
  dedup.check(small);
  assert.deepEqual(dedup.check(small), { duplicate: false }); // below gate
  // The entry was not consumed: still tracked, still below the gate.
  assert.deepEqual(dedup.check(small, 1), { duplicate: true, hit: { firstSeenIndex: 1, tokens: 1 } });
});

test("independent texts do not collide", () => {
  const dedup = new SessionDedup();
  dedup.check("alpha".repeat(100));
  assert.deepEqual(dedup.check("beta".repeat(100)), { duplicate: false });
});

test("clear() resets the session", () => {
  const dedup = new SessionDedup();
  dedup.check(bigText);
  dedup.check(bigText); // referenced
  dedup.clear();
  assert.deepEqual(dedup.check(bigText), { duplicate: false }); // fresh session
});

test("dedupReference names the index and recovery hint", () => {
  const ref = dedupReference({ firstSeenIndex: 7, tokens: 1234 });
  assert.match(ref, /duplicate of result #7/);
  assert.match(ref, /1,234 tok/);
  assert.match(ref, /re-read the file or re-run the command/);
});