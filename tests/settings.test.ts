import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_THRESHOLDS } from "../extensions/lib/compaction.ts";
import { THRESHOLD_KEYS, resolveSettings } from "../extensions/lib/settings.ts";

test("resolveSettings prefers env over persisted over defaults", () => {
  const s = resolveSettings(
    { TK_READ_HEAD: "10", TK_ACTIVE: "on" },
    { active: false, thresholds: { readHead: 99 } },
  );
  assert.equal(s.thresholds.readHead, 10);
  assert.equal(s.active, true);
});

test("persisted applies when env is absent, defaults fill the rest", () => {
  const s = resolveSettings({}, { active: true, thresholds: { lsMax: 5 } });
  assert.equal(s.active, true);
  assert.equal(s.thresholds.lsMax, 5);
  assert.equal(s.thresholds.readHead, DEFAULT_THRESHOLDS.readHead);
});

test("invalid or negative env ints fall back", () => {
  const s = resolveSettings({ TK_READ_HEAD: "abc", TK_LS_MAX: "-3" }, {});
  assert.equal(s.thresholds.readHead, DEFAULT_THRESHOLDS.readHead);
  assert.equal(s.thresholds.lsMax, DEFAULT_THRESHOLDS.lsMax);
});

test("TK_ACTIVE env flags override persisted active", () => {
  assert.equal(resolveSettings({ TK_ACTIVE: "false" }, { active: true }).active, false);
  assert.equal(resolveSettings({ TK_ACTIVE: "1" }, { active: false }).active, true);
  assert.equal(resolveSettings({ TK_ACTIVE: "true" }, {}).active, true);
  assert.equal(resolveSettings({}, { active: false }).active, false);
});

test("THRESHOLD_KEYS covers every threshold field", () => {
  const envKeys = new Set<string>(Object.values(THRESHOLD_KEYS));
  for (const field of Object.keys(DEFAULT_THRESHOLDS)) {
    assert.ok(envKeys.has(field), `missing env key for threshold ${field}`);
  }
});