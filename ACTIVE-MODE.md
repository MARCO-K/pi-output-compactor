# ACTIVE Mode: the reversible compaction pipeline

ACTIVE mode rewrites tool results **before they enter the model's context**.
It runs inside pi's `tool_result` handler and applies to `read`, `grep`,
`find`, `ls`, and a safe subset of bash (`rg`/`grep`, `find`/`fd`, `ls`/`tree`,
`cat`-like readers, `git status|diff|show|log`, test runners). It never
touches error results, targeted reads (`offset`/`limit`), or outputs the
compaction helpers deem too small.

The design principle:

> **Compaction must never lose information the model cannot get back.**
> Every stage of the pipeline is reversible, released, or lossless — and the
> accounting proves it per call.

## The pipeline

```
tool_result event
      │
      ▼
┌─────────────────┐  lib/tool-events.ts
│ 0 · INTAKE      │  classifyResult: tool, args, command, text, token estimate
└─────────────────┘
      │
      ▼
┌─────────────────┐  lib/session-dedup.ts
│ 1 · DEDUP        │  exact repeat this session? ── yes ──▶ reference line ──▶ done
│   (sha256, ≤1000)│                                      (released on re-request)
└─────────────────┘  │ no
                     ▼
┌─────────────────┐  lib/compaction.ts
│ 2 · STRIP         │  stripAnsi: remove ANSI escape codes (ACTIVE only)
└─────────────────┘
      │
      ▼
┌─────────────────┐  lib/command-taxonomy.ts + lib/compaction-policy.ts
│ 3 · COMPACT       │  classify kind → per-kind compaction; policy gates:
│                   │  errors / targeted reads / never-longer / min floors
└─────────────────┘  │ compacted        │ not compactable but ANSI present
      │               ▼                  ▼
      │       ┌──────────────┐    ┌──────────────┐
      │       │ 4 · OFFLOAD   │    │ strip-only   │
      │        │ save original │    │ rewrite      │
      │        │ + pointer    │    │ (no pointer — │
      │        └──────────────┘    │  no content   │
      │                            │  lost)         │
      ▼                            └──────────────┘
  registry handoff + ledger accounting ──▶ patched content returned
```

Report mode (the default) stops after intake + estimation: it measures and
estimates, never rewrites. Estimation is shared; rewriting is ACTIVE-only.

## Stage 0 — Intake (`lib/tool-events.ts`)

`classifyResult(event)` is the single interface both extensions use to read a
`tool_result` event. pi's type guards are structural (`toolName` equality), so
the module needs no pi import and is testable without the runtime:

- `tool`: one of `bash | read | grep | find | ls` (anything else → `null`).
- `args`: normalized — bash becomes `{ command }`, built-ins pass input
  through (the logger applies its allowlist via `jsonSafe`).
- `text`: concatenated text blocks (`textOfContent`), the string every later
  stage operates on.
- `outputTokens`: `estimateTokens(chars)` — chars/4, the repo's one token
  estimator.

## Stage 1 — Session dedup (`lib/session-dedup.ts`)

**Problem.** The single biggest waste source in our own logs: re-reads and
re-runs. An exact repeat delivers content the model already has — 100% waste.
sqz claims up to 92% savings on "output the model already has"; this is the
mechanism behind that number.

**Mechanism.**

- The cleaned text (stage 2 order: dedup hashes the text *as it will be
  delivered*, i.e. post-strip — see below) is hashed with `node:crypto`
  sha256, truncated to 16 hex chars, and tracked in a session-scoped `Map`.
- Each entry records: 1-based occurrence index, char count, and a
  `referenced` flag. The map is capped at 1000 entries with FIFO eviction.
- Verdicts:
  - **unseen** → record it, deliver normally.
  - **seen, not yet referenced, content ≥ `MIN_DEDUP_TOKENS` (100)** → mark
    `referenced`, return the hit. The handler replaces the content with:
    `# [token-saver] duplicate of result #N (~T tok) from this session —
    content unchanged; re-read the file or re-run the command to get it in
    full again.`
  - **seen but already referenced once** → *release*: deliver in full.
  - **seen, below the token gate** → deliver normally; the gate exists because
    a reference costs ~40–60 tokens — below ~100, referencing loses money.

**Reversibility — sticky release.** The `referenced` flag is one-way: once a
duplicate has been referenced, every later occurrence comes back in full.
This is our adaptation of sqz's escape hatch (they ship an `sqz_expand` tool;
we need none, because content stays reproducible from disk or command). If the
model deliberately re-requests content it was given a reference for, it gets
the content — no reference loops, no starvation.

**Honesty rules.**

- The cache is per session and cleared at `session_start` — dedup references
  never pretend to span sessions (the model's memory of old turns may have
  been evicted; a reference to a turn the model can no longer see would be a
  lie).
- The reference names the occurrence index and token count, so the model can
  judge whether re-fetching is worth it.

## Stage 2 — ANSI stripping (`stripAnsi` in `lib/compaction.ts`)

**Problem.** Terminal color codes (`\u001b[31m…`) are real tokens, invisible
to the model's understanding, and they break every line-based heuristic:
cluster templates, `file:line:` grouping, length truncation all miscount.
pi-rtk-optimizer and Chisle both strip ANSI for the same reasons.

**Mechanism.** One standard escape-sequence pattern (SGR + cursor families):

```ts
const ANSI_PATTERN = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;
```

Applied at the head of the ACTIVE path, so **dedup hashes cleaned text and
compaction templates see clean lines**. A **strip-only rewrite** is returned
even when compaction does not apply — colored output under every compaction
floor still earns a rewrite, because codes cost tokens and carry no content.

**Reversibility.** Stripping is technically irreversible but *lossless*: escape
codes encode presentation, not information. Strip-only rewrites carry no
offload pointer precisely because nothing was lost.

**Boundary.** Report mode stays read-only on the raw text — measurement must
reflect what the model would actually receive without rewriting. Errors pass
through untouched.

## Stage 3 — Compaction (`lib/compaction-policy.ts`, `lib/compaction.ts`, `lib/command-taxonomy.ts`)

**Classification.** `command-taxonomy.ts` is the one place that answers "what
kind of command is this?" — quote-aware segment splitting via `shell-quote`,
wrapper stripping (leading `VAR=value` assignments, `sudo`/`command`/`time`
with value-taking flags like `-u`), and git subcommand discovery after global
flags (`git -C /repo status` → `git-status`). Kinds: `grep`, `find`, `ls`,
`tree`, `cat`, `git-status`, `git-diff`, `git-log`, `git-mutating`, `test`,
`docker-ps`, `other`. Compaction, savings estimation, waste detection, and
report keying all consume the same classification, so they cannot drift.

**Per-kind compaction** (all pure functions in `compaction.ts`):

| Kind | Strategy |
|---|---|
| grep-like | group by `file:line:`, cap matches per file / globally, truncate long lines, summarize omissions |
| read | keep head lines + deduplicated signature lines, report exact omitted ranges with offset/limit hints |
| find | group paths by directory past a threshold, keep counts |
| ls | classify dirs/files, cap entries, summarize |
| tree / git status / diff / log | head + tail windows |
| test output | keep failure lines + summary + tail; **collapse runs of ≥5 consecutive same-template lines** (logreduce-style clustering: digits normalized, first line kept + count note) |
| git add/commit/push/pull | estimated only, not compacted (candidate for the future) |

**Policy gates** (`compactToolResult` in `compaction-policy.ts`):

- never rewrite errors;
- never rewrite targeted reads (`offset`/`limit` — already narrowed);
- never return something as long as the input (`compacted.length >= text.length` → `null` — headers and indents can make "compaction" *longer* for short-line outputs);
- respect size floors (bash: 1200 chars ≈ 300 tokens; per-kind `minChars` for estimation).

**Failure posture.** `tryCompactToolResult` wraps the decision: a throw
degrades to *no compaction* and increments a failure counter surfaced in
`/tk-save`. Best-effort features must never be the reason a tool result
misbehaves.

**Reversibility.** Compaction is the only stage that drops content — which is
exactly why stage 4 exists. Read compaction additionally embeds recovery
affordances in its output (exact omitted ranges with offset/limit hints; test
output keeps every failure line and the error tail via `preserveErrorTail`).

**Estimate/compaction alignment.** The report-mode estimate models the
compactor's actual capability: only kinds in `COMPACTABLE_BASH_KINDS`
contribute ratios, and outputs below `BASH_MIN_COMPACT_CHARS` — the compactor's
own floor — get no estimate at all. `potential` therefore never promises
savings the compactor would refuse, which is what makes a session of small
outputs read as `actual 0, potential 0` (truth) rather than `actual 0,
potential 2,856` (misleading).

## Stage 4 — Recoverable elision (`lib/output-cache.ts`)

**Mechanism.** When compaction actually drops lines (`compact !== workText`),
the handler writes the **original delivered text** to
`~/.pi/agent/tool-output-cache/<sha256(toolCallId)[:16]>.txt` and appends a
pointer line to the compacted view:

```
# [token-saver] full original output (~T tok) saved to <path> — read it if
the compacted view is not enough.
```

- The cache is capped at 20MB with oldest-first pruning (bounded disk).
- File names are content-free hashes of the `toolCallId` (stable,
  separator-free, no collisions across calls).
- **Best-effort**: a failed offload degrades to a pointerless compaction —
  never to a broken tool result.
- Strip-only rewrites carry no pointer: no content was lost.

**Reversibility.** Full: the model can `read` the cache file at any time.
This is Chisle's "full output saved to a file" and tameru's "recoverable
originals", adapted to a session cache instead of ad-hoc files.

## Cross-cutting: accounting that proves the claims

- **Compaction handoff** (`lib/compaction-registry.ts`): token-saver records
  original/compacted sizes keyed by `toolCallId`; tool-logger consumes the
  record so the log carries what the tool *produced*, not what the model
  *saw*. Waste detection and cost accounting stay honest under ACTIVE mode.
- **Savings ledger** (`lib/savings-ledger.ts`): per-command aggregates;
  `/tk-save` reports **actual** (measured, ACTIVE) and **potential**
  (estimated) separately.
- **Waste detection** (`lib/tool-log.ts`): re-reads, large outputs, broad
  scans, unfiltered `gh --json` — flagged per session, aggregated by base
  flag name.
- **Per-call honesty**: every claim is measured per call. We make no
  aggregate run-cost claims — tokbench's pilot showed middleware runs can
  bill *more* overall when the agent path lengthens, even with verified
  per-request compression. The log makes the per-call truth auditable;
  run-level economics are explicitly out of scope.

## Reversibility summary

| Stage | Drops | Recovered by |
|---|---|---|
| dedup | full content of an exact repeat | sticky release (re-request → full content); source on disk / command re-runnable |
| strip | nothing (presentation only) | — (lossless) |
| compact | elided lines | offload pointer; offset/limit hints in read compaction; failures + error tail preserved |
| offload | nothing (adds a file) | direct `read` of the cache path; cache itself bounded (20MB, pruned) |

## Why this is distinctive among surveyed peers

- **sqz** (pre-injection compression + dedup): we adapt its dedup, but its
  escape hatch is an `sqz_expand` tool — ours is *release-on-re-request*,
  which needs no extra tool surface. sqz passes source code through
  unchanged; we compact reads with recovery hints instead.
- **Chisle** (ruleset package): its tool-output compressor offloads full
  output to a file — we adopt exactly that (capped session cache). Its
  benchmark (28% of raw output across 37 commands, accuracy held) externally
  validates the approach. Its prose/code axes are output-side, a different
  module.
- **tameru** (query-aware compaction): its "hand back the original when
  unsure" converges with our fail-open policy (compaction returns `null`
  when unsure) and our offload. Query-aware extraction is not borrowable:
  `tool_result` events carry no task query and pi exposes no conversation
  context.
- **rtk / pi-rtk-optimizer**: command rewriting via a proxy binary. We
  compact at the extension level — deterministic, in-process, no proxy, no
  model, one small runtime dependency.
- **lean-ctx / headroom**: tool-level runtime and wire-level proxy —
  complementary layers, different seams.

## Implementation notes

- **Modules**: everything above is pure or near-pure TypeScript in
  `extensions/lib/` (11 modules); the two extensions are thin shells
  (intake → act → report). No build step needed to run from source;
  `npm run bundle` produces self-contained `dist/*.js` for other
  environments.
- **Testing strategy**: pure modules are tested directly (88 tests,
  `node --test`, no pi runtime). Extension handlers are tested through a stub
  `ExtensionAPI` with an isolated `HOME` — including the dedup
  reference/release cycle, the offload round-trip, and ANSI-clean output.
- **Fixture uniqueness matters**: because dedup is content-addressed, handler
  tests that share fixture text dedup-collide across tests. Each test carries
  a unique marker line. (This was a real bug caught by the suite — the
  feature working "too well".)
- **Constraints kept**: deterministic, no model calls, no network, inline in
  the handler (fast, never fails a tool result), session state never spans
  sessions, report mode read-only.