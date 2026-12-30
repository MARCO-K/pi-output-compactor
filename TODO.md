# TODO — open topics

Open ideas and deliberate non-actions from the architecture reviews. Items
here were considered and consciously deferred; the "leave alone" entries exist
so future reviews don't re-suggest them without new evidence.

## Next up

- [x] **Quote-aware segment splitting** (done 2026-12-30): `splitSegments` now
  parses through `shell-quote` (the TS counterpart of Python's `bashlex`), so
  separators inside quotes stay inside words. Only runtime dependency added.
- [x] **Handler regression tests** (done 2026-12-30): `token-saver-handler.test.ts`
  runs the real `tool_result` handler against a stub ExtensionAPI after a
  const-assignment crash slipped through (ACTIVE mode + no-op compaction).
  Lib-only tests don't exercise extension handlers — keep them in the loop for
  handler changes.
- [ ] **Savings Ledger extraction.** `State` (samples ring, by-command
  aggregates, totals) and the percentage formatting live in
  `token-saver-report.ts`'s closure; `/tk-save` formatting is untested. Extract
  a pure `lib/savings-ledger.ts` — `observe(...)` + `summary()` — so the report
  has one testable interface and the extension shrinks to a caller. Mirrors
  what `lib/tool-log.ts` did for the logger.

## Worth exploring

- [ ] **Built-in ratios placement.** `BUILTIN_RATIOS` (read/grep/find/ls
  estimation ratios) now lives in `lib/compaction-policy.ts`. Consider moving
  them into the command taxonomy's orbit (a sibling `TOOL_ESTIMATION_RULES`
  map) so *all* estimation metadata has one home — or decide the policy module
  is the right home and close this item.
- [ ] **Kind-based report keying.** `commandKey` still derives report rows
  (`"git status"`) from raw tokens while compaction reasons about kinds, so
  `rg` and `ripgrep` split rows that the taxonomy treats as one kind. A
  kind-based key would align the report with the taxonomy; trade-off is
  coarser grouping. Only do this if the mismatch actually bites.
- [ ] **`report()` has no tests.** `lib/report.ts` is trivial but untested; a
  fake-ctx test would cover the notify/stderr branches if it ever grows logic.
- [ ] **Exact token counting (`js-tiktoken`).** Python's `tiktoken`/`js-tiktoken`
  give exact BPE counts, but only for OpenAI models; pi is multi-provider, so
  chars/4 stays the honest default. Revisit only if OpenAI-family providers
  dominate usage and the estimate error becomes visible.
- [ ] **logreduce-style event clustering for test/log output.** Python's
  `logreduce` clusters repeated log lines and keeps outliers. Our
  `compactTestOutput` keeps failures + summary, but hundreds of near-identical
  "✓ passed" lines still cost tokens; clustering could compress them harder.
  An idea to port, not a dependency (pure TS, no model).
- [ ] **Compare against the ecosystem peers.** `rtk-ai/rtk` (the reference our
  "RTK-style" comment names), `MasuRii/pi-rtk-optimizer` (★301, same Pi
  harness), `yvgude/lean-ctx` (tool-level context runtime),
  `chopratejas/headroom` (wire-level proxy). Diff their dispatch rules against
  our taxonomy; pi-rtk-optimizer is the closest peer and a possible upstream.
  Rejected as fits: `llmlingua`/`sumy` (model-based, non-deterministic, heavy
  deps — our compaction must stay deterministic and dependency-free).

## Leave alone (decided, with reasons)

- **Compaction-registry handoff** stays implicit (globalThis symbol, 5-min
  TTL, take-once). It is ordering-sensitive, but it is the only sane seam
  between two independently-loaded extensions, it is tested, and any
  alternative (merging the extensions, writing the log from token-saver) is a
  larger change with worse coupling. Revisit only if records are ever missed
  in practice.
- **Waste heuristics stay in `lib/tool-log.ts`** (node_modules scans,
  `gh --json` unfiltered, shell loops). They are record-level flags, not
  command kinds; folding them into the taxonomy would mix two vocabularies.
- **`/tk-save` numbers moved** after the taxonomy unification: estimation now
  counts `ripgrep`/`egrep`/`fgrep`, `git show`, and wider test-runner matches
  as compactable (previously ratio 1.0), and skips outputs below each kind's
  `minChars`. Expected consequence, not a regression — don't "fix" it back.
- **Savings claims stay per-call.** `Entelligentsia/tokbench`'s pilot found
  middleware runs billed *more* overall (+27–59%) because the run path got
  longer, even where per-request compression was verified real. Our
  `/tk-save` accounts per-call savings honestly; don't chase aggregate run-cost
  claims without measuring run length.