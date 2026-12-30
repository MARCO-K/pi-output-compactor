import test from "node:test";
import assert from "node:assert/strict";
import { report } from "../extensions/lib/report.ts";

test("report notifies when a UI is attached", () => {
  const notifications: { message: string; level?: string }[] = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string, level?: string) => { notifications.push({ message, level }); } },
  };
  report(ctx, "Title", ["line one", "line two"]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].message, "Title\n\nline one\nline two");
  assert.equal(notifications[0].level, "info");
});

test("report falls back to stderr without a UI", () => {
  const written: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string) => {
    written.push(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    report({ hasUI: false, ui: { notify: () => {} } }, "Title", ["a", "b"]);
    // A missing hasUI flag also means no UI.
    report({ ui: { notify: () => {} } } as never, "Title2", ["c"]);
  } finally {
    process.stderr.write = original;
  }
  assert.deepEqual(written, ["Title\n\na\nb\n", "Title2\n\nc\n"]);
});