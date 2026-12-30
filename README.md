# pi-output-compactor

Token-saving extensions for the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent):
compact noisy tool output **before it enters context**, and log, cost, and
waste-audit what remains.

Two extensions, seven commands, one runtime dependency (`shell-quote`).

## What it does

**token-saver** measures every `read`/`grep`/`find`/`ls`/`bash` tool result and
can rewrite it in ACTIVE mode:

- **Report mode** (default, read-only): measures output and estimates what an
  [RTK-style](https://github.com/rtk-ai/rtk) compaction *could* save.
- **ACTIVE mode**: rewrites safe outputs before they reach the model —
  grouped/trimmed grep matches, head+signature reads, directory-grouped find
  results, capped ls listings, head/tail git output, failure-preserving test
  output. Never touches errors, targeted reads (`offset`/`limit`), or outputs
  too small to be worth compacting.
  ANSI escape codes are stripped in ACTIVE mode (they cost real tokens and
  break line templates — pi-rtk-optimizer and Chisle do the same); a
  strip-only rewrite is returned even when compaction doesn't apply. Two
  safety mechanisms, adapted from surveyed peers (Chisle, sqz, tameru):
  - **Session dedup**: an exact repeat of tool output within a session becomes
    a short reference; a referenced duplicate is *released*, so a deliberate
    re-request always gets full content back.
  - **Recoverable elision**: every compaction preserves the original output in
    a capped session cache (`~/.pi/agent/tool-output-cache`) and the
    compacted view points at it — no compaction is irreversible.

  The full pipeline — dedup → strip → compact → offload, per-stage mechanisms,
  and the reversibility design — is documented in
  [ACTIVE-MODE.md](ACTIVE-MODE.md).

**tool-logger** appends every tool call to `~/.pi/agent/tool-log.jsonl`
(size, estimated tokens, estimated cost, active model, waste flags) and
provides the audit commands. In ACTIVE mode it still records the *original*
output size, so waste detection and cost accounting reflect what the tool
produced, not what the model saw.

## Commands

| Command | Extension | What it does |
|---|---|---|
| `/tk-save` | token-saver | Savings report: actual (ACTIVE) and potential (estimated), per command |
| `/tk-mode [on\|off]` | token-saver | Show or toggle ACTIVE mode (persisted) |
| `/tk-status` | token-saver | Show active thresholds and settings path |
| `/tk-set <KEY> <value>` | token-saver | Change a threshold or `TK_ACTIVE` at runtime (persisted) |
| `/tk-log` | tool-logger | Show the tool-log path |
| `/tk-waste` | tool-logger | Waste-flagged calls: re-reads, broad scans, unfiltered `gh --json`, large output |
| `/tk-cost` | tool-logger | Aggregate cost/tokens by model and tool |

## Configuration

Settings resolve with fixed precedence: **env vars > persisted file >
defaults**. The persisted file is `~/.pi/agent/token-saver-settings.json`
(written by `/tk-mode` and `/tk-set`).

| Env var | Default | Meaning |
|---|---|---|
| `TK_ACTIVE` | off | `1`/`true`/`on` enables ACTIVE mode |
| `TK_READ_HEAD` | 50 | Head lines kept per read |
| `TK_READ_SIG` | 60 | Signature lines kept per read |
| `TK_GREP_PER_FILE` | 15 | Matches kept per file |
| `TK_GREP_LINE_LEN` | 160 | Max match line length |
| `TK_GREP_MAX_FILES` | 20 | Max files shown |
| `TK_GREP_MAX_TOTAL` | 100 | Max total matches |
| `TK_LS_MAX` | 40 | Entries kept per ls |
| `TK_FIND_LIST_MAX` | 50 | Paths kept before find grouping |

## Install

### Bundled (recommended — no repo or node_modules needed at runtime)

pi loads `*.js` from its extensions directory, so two files are enough:

```sh
git clone https://github.com/MARCO-K/pi-output-compactor && cd pi-output-compactor
npm install
npm run bundle
npm run install-extensions          # -> ~/.pi/agent/extensions
```

Then run `/reload` in pi. To install into another pi directory:

```sh
node scripts/install-extensions.mjs /path/to/other/.pi/agent/extensions
```

The install script skips a bundle when a same-named `.ts` source already sits
in the target — source mode and bundles would both load and double every tool
result.

### From source (development)

Symlink the extensions instead, so `/reload` picks up edits:

```sh
ln -sfn "$PWD/extensions/tool-logger.ts" ~/.pi/agent/extensions/tool-logger.ts
ln -sfn "$PWD/extensions/token-saver-report.ts" ~/.pi/agent/extensions/token-saver-report.ts
```

## Library use (without pi)

The shared modules are pure TypeScript with no pi imports. They are bundled
as a single import surface:

```js
import { classifyCommand, compactToolResult, estimateTokens } from "./dist/pi-output-compactor-lib.js";
```

Or import the sources directly from `extensions/lib/` (Node ≥ 22 type
stripping, or any TS loader).

## Architecture

Extensions are thin shells (intake → act → report); all logic lives in pure
modules behind small interfaces, tested without pi:

| Module | Responsibility |
|---|---|
| `lib/tool-events.ts` | Tool Result Intake: `classifyResult` — one interface for reading `tool_result` events |
| `lib/command-taxonomy.ts` | The one place that answers "what kind of command is this?" (quote-aware via `shell-quote`) |
| `lib/compaction.ts` | Pure output-compaction helpers + thresholds |
| `lib/compaction-policy.ts` | What happens to a result: estimate + ACTIVE-mode rewrite decision |
| `lib/session-dedup.ts` | Session-scoped dedup: exact repeats → references, with sticky release |
| `lib/output-cache.ts` | Recoverable elision: compacted output preserves the original (capped, pruned) |
| `lib/savings-ledger.ts` | Savings accounting + report rendering |
| `lib/settings.ts` | Pure settings resolve (env > persisted > defaults) + disk adapters |
| `lib/tool-log.ts` | Log record shape, parsing, aggregation, waste detection |
| `lib/compaction-registry.ts` | toolCallId handoff so the logger records original sizes after compaction |
| `lib/report.ts` | Shared multi-line notify/stderr helper |

## Honest notes

- Token estimates use **chars/4** — an approximation. Exact tokenizers are
  provider-specific; pi is multi-provider.
- The potential estimate models compaction capability (compactable kinds,
  size floors) — it never promises savings the compactor would refuse.
- Savings are accounted **per call**. Per-call compression being real does not
  mean a run is cheaper — longer agent paths can outgrow the savings.
- Cost figures are **attribution, not billing** (model cost metadata × output
  tokens).
- Waste flags are informational; counters are per session.
- The tool log rotates past 5MB into one backup generation
  (`tool-log.1.jsonl`).

## Inspiration & related work

**Original repo:** this work belongs to the lineage of
[holocen/pi-token-trimmer](https://github.com/holocen/pi-token-trimmer)
(MIT) by [@holocen](https://github.com/holocen) — slim, low-overhead
extensions for the pi coding agent that cut per-turn token overhead and track
costs in real time.

The compaction approach is additionally inspired by **RTK** —
[rtk-ai/rtk](https://github.com/rtk-ai/rtk) (Apache-2.0), created and
maintained by the [rtk-ai](https://github.com/rtk-ai) organization (top
contributors [@KuSh](https://github.com/KuSh) and
[@aeppling](https://github.com/aeppling)); the extension headers say
"RTK-style" in its honor. RTK runs as a CLI proxy that rewrites commands;
this repo takes the same output-compaction idea at the extension level — no
proxy, no command rewriting.

Peers surveyed during development:

- [MasuRii/pi-rtk-optimizer](https://github.com/MasuRii/pi-rtk-optimizer) —
  RTK-style rewriting + output compaction for pi
- [yvgude/lean-ctx](https://github.com/yvgude/lean-ctx) — tool-level context
  runtime
- [chopratejas/headroom](https://github.com/chopratejas/headroom) —
  wire-level compression proxy
- [Entelligentsia/tokbench](https://github.com/Entelligentsia/tokbench) —
  independent eval of token-saving middleware (the reason this repo accounts
  savings per call rather than claiming run-level costs)

## Development

```sh
npm test          # node --test, no build step
npm run bundle   # dist/ bundles (gitignored)
git config core.hooksPath .githooks   # pre-commit runs the test suite
```

`CONTEXT.md` is the domain glossary; `TODO.md` records open ideas and
deliberate non-actions with reasons.

## License

MIT — see [LICENSE](LICENSE).