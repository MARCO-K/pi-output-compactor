# CONTEXT.md

Domain vocabulary for pi-output-compactor. New modules and renames should use
these terms; add new terms here as they crystallize.

## Terms

- **Tool Result Intake** — `lib/tool-events.ts`. The single interface
  (`classifyResult`) that reads a pi `tool_result` event for both extensions:
  tool name, normalized args, bash command, concatenated text, and token
  estimate. pi's type guards are structural (`toolName` equality), so the
  intake needs no pi import and is testable without the runtime.

- **Compaction** — `lib/compaction.ts`. Pure output-compaction helpers
  (read/grep/find/ls/bash/test output) plus the thresholds that parameterize
  them. Compaction never decides *which* commands are safe; the Command
  Taxonomy does.

- **Command Taxonomy** — `lib/command-taxonomy.ts`. The one place that answers
  "what kind of command is this?" A **kind** (grep, find, ls, tree, cat,
  git-status, git-diff, git-log, git-mutating, test, docker-ps, other) drives
  compaction dispatch, savings estimation rules, broad-scan waste detection,
  and report keying, so those consumers cannot drift apart.

- **Compaction Policy** — `lib/compaction-policy.ts`. The pure decision layer
  for token-saver: `estimateCompressedChars` says how much savings a result is
  estimated to allow (outputs below the kind's **minChars** get no estimate),
  and `compactToolResult` says whether ACTIVE mode rewrites a result (never
  errors, never targeted reads, never outputs the compaction helpers deem too
  small). The extension holds no policy of its own.

- **Session Dedup** — `lib/session-dedup.ts`. Exact repeats of tool output
  within a session become short references instead of full re-deliveries.
  A referenced duplicate is **released**: the next occurrence returns in full,
  so a deliberate re-request never starves. Below `MIN_DEDUP_TOKENS` a
  reference would cost more than it saves, and none is issued.

- **Recoverable Elision** — `lib/output-cache.ts`. Compaction never loses
  information the model cannot get back: the original output is preserved in
  a capped session cache (`tool-output-cache`, oldest-first pruning) and the
  compacted view carries a pointer line to it.

- **ANSI Stripping** — `stripAnsi` (compaction.ts) runs at the head of the
  ACTIVE path: dedup and compaction operate on cleaned text, and a strip-only
  rewrite is returned even when compaction does not apply (no offload pointer
  — no content is lost). Report mode stays read-only on the raw text.

- **Savings Accounting** — `lib/savings-ledger.ts`. A pure `SavingsLedger`
  observes one entry per tool result and keeps per-command aggregates and
  totals; `formatReport`/`formatFooter` render the `/tk-save` lines and the
  status-bar footer. Two modes: **report mode** measures output and estimates
  **potential savings**; **ACTIVE mode** rewrites output and reports **actual
  savings**. Estimates use chars/4. The extension holds no accounting of its
  own.

- **Compaction Handoff** — `lib/compaction-registry.ts`. toolCallId-keyed
  handoff so the logger records original output sizes when token-saver rewrites
  content in ACTIVE mode.

- **Tool Log** — `lib/tool-log.ts` + `tool-logger.ts`. The JSONL cost log
  (`~/.pi/agent/tool-log.jsonl`). The log module is pure (record shape,
  parsing, aggregation, waste detection); the extension owns the file handle
  and per-session state.

- **Waste Detection** — flags on Tool Log records: large output, broad scans,
  node-modules scans, unfiltered `gh --json`, shell loops, and re-reads.
  Re-read counters live in the caller (one map per session), not module state.

- **Settings** — `lib/settings.ts`. Token-saver settings resolve with a fixed
  precedence: **env vars > persisted file > defaults**. `resolveSettings` is
  pure; `loadPersisted`/`savePersisted` are the disk adapters.