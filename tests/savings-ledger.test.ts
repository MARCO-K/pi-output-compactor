import test from "node:test";
import assert from "node:assert/strict";
import { SavingsLedger, formatFooter, formatReport } from "../extensions/lib/savings-ledger.ts";

function ledgerWith() {
  const ledger = new SavingsLedger();
  ledger.observe({ key: "grep", outputTokens: 5000, estimatedSavedTokens: 4000, actualSavedTokens: 4800, compacted: true });
  ledger.observe({ key: "read", outputTokens: 3000, estimatedSavedTokens: 2400, actualSavedTokens: 2000, compacted: false });
  return ledger;
}

test("observe accumulates per command and totals", () => {
  const ledger = new SavingsLedger();
  ledger.observe({ key: "grep", outputTokens: 1000, estimatedSavedTokens: 800, actualSavedTokens: 900, compacted: true });
  ledger.observe({ key: "grep", outputTokens: 1000, estimatedSavedTokens: 50, actualSavedTokens: 100, compacted: false });
  ledger.observe({ key: "read", outputTokens: 500, estimatedSavedTokens: 100, actualSavedTokens: 0, compacted: false });
  const s = ledger.summary();
  assert.equal(s.outputTokens, 2500);
  assert.equal(s.estimatedSavedTokens, 950);
  assert.equal(s.actualSavedTokens, 1000);
  assert.equal(s.compactedCalls, 1);
  const grep = s.byCommand.get("grep")!;
  assert.equal(grep.calls, 2);
  assert.equal(grep.compactedCalls, 1);
  assert.equal(grep.outputTokens, 2000);
  assert.equal(s.byCommand.get("read")!.calls, 1);
});

test("formatFooter returns null before any measurement", () => {
  assert.equal(formatFooter(new SavingsLedger().summary(), true), null);
  assert.equal(formatFooter(new SavingsLedger().summary(), false), null);
});

test("formatFooter renders both modes", () => {
  const s = ledgerWith().summary();
  assert.equal(formatFooter(s, true), "[ACTIVE] saved 6,800 tok actual (85% of 8,000; potential 6,400)");
  assert.equal(formatFooter(s, false), "[report] 6,400 tok potential savings (80% of 8,000)");
});

test("formatReport in ACTIVE mode: totals, sorted rows, notes", () => {
  const text = formatReport(ledgerWith().summary(), true).join("\n");
  assert.match(text, /^Mode: ACTIVE \(rewriting\)$/m);
  assert.match(text, /Output tokens measured: 8,000/);
  assert.match(text, /Actual tokens saved: 6,800 \(85\.0%\) across 1 compacted calls/);
  assert.match(text, /Potential savings \(estimated\): 6,400 \(80\.0%\)/);
  assert.match(text, /^By command \(actual \/ estimated\):$/m);
  // grep (4,800 actual) sorts before read (2,000 actual).
  assert.ok(text.indexOf("grep  x1") < text.indexOf("read  x1"));
  assert.match(text, /grep  x1 \(1 compacted\)  actual 4,800 tok \(96%\)  est 4,000 tok \(80%\)/);
  assert.match(text, /read  x1 \(0 compacted\)  actual 2,000 tok \(67%\)  est 2,400 tok \(80%\)/);
  assert.match(text, /Active mode: read\/grep\/find\/ls and safe bash outputs were compacted in context\./);
  assert.match(text, /Token estimates use chars\/4\./);
});

test("formatReport in report mode: potential-only rows, sorted by estimate", () => {
  const text = formatReport(ledgerWith().summary(), false).join("\n");
  assert.match(text, /^Mode: report \(read-only\)$/m);
  assert.match(text, /Potential savings \(estimated, nothing rewritten\): 6,400 \(80\.0%\)/);
  assert.match(text, /^By command \(potential savings\):$/m);
  assert.ok(text.indexOf("grep  x1") < text.indexOf("read  x1"));
  assert.match(text, /grep  x1  saved 4,000 tok \(80%\)/);
  assert.match(text, /read  x1  saved 2,400 tok \(80%\)/);
  assert.match(text, /Read-only: no outputs were rewritten\./);
});