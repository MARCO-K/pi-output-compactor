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
- [x] **Handler hardening, log rotation, pre-commit hook** (done 2026-12-30):
  `tryCompactToolResult` degrades compaction failures to no-op (counted,
  surfaced in `/tk-save`); `tool-logger-handler.test.ts` pins the registry
  handoff, waste flags, and 5MB rotation against an isolated HOME; the
  pre-commit hook runs `npm test` (`core.hooksPath = .githooks`).
- [x] **Savings Ledger extraction** (done 2026-12-30): `lib/savings-ledger.ts`
  owns accounting (`observe`/`summary`) and rendering (`formatReport` /
  `formatFooter`); `/tk-save` and the status footer are pure calls into it, and
  the accounting/formatting logic is now tested without pi. The `samples` ring
  was dropped in the process — it was pushed and shifted but never read.

## Worth exploring

- [ ] **Built-in estimate alignment.** `BUILTIN_RATIOS` gates `read` at 120
  chars, but `compactRead` only compacts files over ~58 lines (~2.3KB): small
  reads get an optimistic potential. Aligning needs line counts in the
  estimate (pass them through) or accepting the optimism. The bash side
  aligned 2026-12-30 (compaction-floor + compactable-kind gating).
- [x] **Recoverable elision — offload compacted output to a file** (done
  2026-12-30): `lib/output-cache.ts` preserves the original of every
  compaction in `~/.pi/agent/tool-output-cache` (20MB cap, oldest-first
  pruning) and the compacted view carries a pointer line. Best-effort: a
  failed offload degrades to a pointerless compaction.
- [x] **Session dedup references** (done 2026-12-30): `lib/session-dedup.ts`
  — exact repeats within a session become short references (≥100 tok gate);
  a referenced duplicate is released so deliberate re-requests get full
  content (no reference loops); cleared at session_start.
- [x] **ANSI stripping in ACTIVE mode** (done 2026-12-30): `stripAnsi`
  (compaction.ts) runs at the head of the ACTIVE path — dedup and compaction
  see cleaned text, and a strip-only rewrite is returned even when
  compaction doesn't apply (no offload pointer; no content lost). Survey
  sources: pi-rtk-optimizer + Chisle. Report mode stays read-only.
- [ ] **Candidate kinds and behaviours from the peer comparison** — *closed
  for now (2026-12-30)*: needs real output samples to tune, so no blind
  implementation. Re-open by running `git commit`/`eslint`/`kubectl`/colored
  bash commands through the logger and building the kinds from the data.
  Surveyed 2026-12-30 (`rtk-ai/rtk` README, `MasuRii/pi-rtk-optimizer` README):
  - `git add/commit/push/pull` → rtk replaces the progress output with a
    confirmation line. We classify them (`git-mutating`) and estimate savings
    but never compact. Candidate: head/tail or confirmation-only compaction.
  - `eslint` / `cargo clippy` → rtk groups findings by rule and file. Our
    test-runner regex covers `ruff check` but not these. Candidate: a
    `lint` kind with rule-grouped compaction (needs real output samples).
  - `kubectl` / `docker ps` → rtk keeps essential fields only. We estimate
    `docker-ps` but have no `kubectl` kind at all.
  - **ANSI stripping** → pi-rtk-optimizer strips terminal color codes before
    measuring/compacting. We don't: ANSI codes inflate char counts and can
    break line templates. Candidate: strip in Tool Result Intake (careful:
    changes what the model sees — needs its own mode decision).
  - rtk also collapses passing tests to a count; our run-clustering covers the
    common shape already.
- [ ] **`gh-json-unfiltered` output guard.** From the 2026-12-30 waste review:
  1 false positive in 1,356 records — a 72-token setup script that mentioned
  `gh --json` got flagged. Unlike broad-scan (≥500 tok) and shell-loop
  (≥1000 tok), this rule has no output-size guard. Consider a minimum-token
  threshold; pick it from real `gh --json` payload sizes rather than guessing.
- [ ] **Exact token counting (`js-tiktoken`).** Python's `tiktoken`/`js-tiktoken`
  give exact BPE counts, but only for OpenAI models; pi is multi-provider, so
  chars/4 stays the honest default. Revisit only if OpenAI-family providers
  dominate usage and the estimate error becomes visible.
- [x] **`report()` tests** (done 2026-12-30): `tests/report.test.ts` covers the
  notify branch (message + level) and the stderr fallback, including a missing
  `hasUI` flag.
- [x] **logreduce-style event clustering** (done 2026-12-30): `renderSelectedLines`
  now collapses runs of ≥5 consecutive same-template lines (digits normalized)
  into the first line + a count note. A 302-line test-runner output compresses
  to 8 lines. Ported as an idea, no dependency.
- [x] **Peer comparison** (done 2026-12-30): rtk is a command *rewriter* with a
  bash compressor layer; our approach (output compaction, no command rewriting)
  stays. pi-rtk-optimizer delegates all rewrite policy to the `rtk` binary —
  the opposite of our taxonomy's single-source design, but same instinct.
  Concrete gaps landed in the candidate-kinds item above. lean-ctx/headroom
  are different middleware layers (tool-level runtime / wire proxy) — nothing
  to incorporate.

## Leave alone (decided, with reasons)

- **Built-in ratios stay in `lib/compaction-policy.ts`.** Decided
  2026-12-30: single-consumer data lives with its consumer. The bash rules sit
  in the taxonomy because their *classification* is shared with compaction,
  waste detection, and keying; `BUILTIN_RATIOS` feed only
  `estimateCompressedChars`, so they sit beside it. Moving them into the
  taxonomy would widen its interface without adding a consumer.
- **Report keying stays token-based (`commandKey`), not kind-based.** Decided
  2026-12-30: report rows are a human-facing view. The `rg`/`grep` split is
  useful attribution, and the est-vs-actual gap rows (e.g. `rg x2 (0
  compacted)`) are informative rather than confusing — real `/tk-save` output
  showed no confusion. Kind names would also read worse (`tail` would show as
  `cat`). Revisit only if rows ever mislead.
- **Model-based summarization stays out** (`llmlingua`, `sumy`, similar).
  Non-deterministic, model downloads, heavy deps — compaction must stay
  deterministic, fast, and dependency-free. Clustering (done) is the ceiling
  of what we port from that world.
- **Query-aware extraction stays out** (tameru: "an extract chosen against
  your question"). Considered 2026-12-30: `tool_result` events carry no task
  query and pi's API exposes no conversation context to select against. Our
  fail-open design (compaction returns null when unsure) already converges
  with tameru's "hand back the original when unsure".
- **Safety carve-outs already converge** (sqz passes source code through
  unchanged, preserves stack traces). `compactTestOutput` keeps failures and
  `preserveErrorTail` keeps error tails. "Source unchanged" is a philosophy
  difference; our read compaction stays (validated in real use).
- **Other-layer projects noted, not adopted**: Chisle's terse-prose/YAGNI
  axes are output-side (different module); governor is quota/session
  management; sdl-mcp is a structured symbol-graph layer (complementary, not
  a mechanism to borrow). Chisle's benchmark (28% of raw output across 37
  commands, 73% task cost, accuracy held) externally validates the
  output-compaction approach.
- **tree-sitter stays out (for now).** Evaluated 2026-12-30: the real gaps
  (env-var prefixes, `sudo -u`, `git -C <dir>`, `git --no-pager`) are fixed
  with targeted normalization in `classifySegment`; subshells (`(rg foo)`)
  and `xargs` wrappers stay `other` by design — that parsing territory is
  where `tree-sitter-bash` (WASM) would pay off. Revisit when (a) `other`
  rows in `/tk-save` repeatedly should have been kinds, or (b)
  `compactRead` signature extraction becomes a goal (then tree-sitter for the
  top 2–3 languages, regex heuristic as fallback). The module's constraints —
  inline, deterministic, never fail, dependency-light — argue against grammar
  zoos for arbitrary file types today.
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