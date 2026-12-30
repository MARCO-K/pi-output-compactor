# pi-agent-config

Personal pi coding-agent extensions.

## Extensions

- `extensions/tool-logger.ts` — logs tool-call output size/tokens/cost to
  `~/.pi/agent/tool-log.jsonl`, shows the active model in the status bar, and
  provides `/tk-log`, `/tk-waste`, and `/tk-cost`. In token-saver ACTIVE mode it
  still records original output sizes (via `lib/compaction-registry.ts`) plus
  `compactedTokens`. The log rotates past 5MB into one backup generation
  (`tool-log.1.jsonl`); report commands read the current file only.
- `extensions/token-saver-report.ts` — measures and (optionally) compacts tool
  output before it enters context. Provides `/tk-save`, `/tk-mode [on|off]`,
  `/tk-status`, and `/tk-set <KEY> <value>`. Settings persist to
  `~/.pi/agent/token-saver-settings.json`; env vars (`TK_ACTIVE`, `TK_*`) take
  precedence.
  - ACTIVE mode compacts `read`/`grep`/`find`/`ls` plus a safe bash subset:
    `rg`/`grep`, `find`/`fd`, `ls`/`tree`, `git status|diff|show|log`, and
    common test runners.
  - Skips error results, targeted reads (`offset`/`limit`), and small outputs.
  - `/tk-save` reports actual saved tokens in ACTIVE mode and potential
    (heuristic) savings in report mode. The estimate skips outputs below the
    kind's `minChars` (tiny outputs get no potential-savings figure).

## Shared modules

- `extensions/lib/compaction.ts` — pure compaction helpers + thresholds.
- `extensions/lib/command-taxonomy.ts` — the one place that answers "what kind
  of command is this?" (kinds, savings-estimate rules, broad-scan detection,
  report keys). Consumed by compaction, the savings estimate, and waste
  detection so they cannot drift. Segment splitting is quote-aware via
  `shell-quote` (separators inside quotes stay inside words).
- `extensions/lib/compaction-policy.ts` — pure policy for what token-saver does
  with a result: `estimateCompressedChars` (report-mode estimate, gated by the
  kind's `minChars`) and `compactToolResult` (the ACTIVE-mode rewrite
  decision). The extension holds no compaction policy of its own.
- `extensions/lib/savings-ledger.ts` — pure savings accounting
  (`SavingsLedger.observe`/`summary`) plus `formatReport`/`formatFooter`
  rendering for `/tk-save` and the status bar.
- `extensions/lib/tool-events.ts` — Tool Result Intake: `classifyResult` is the
  single interface both extensions use to read a `tool_result` event (tool,
  normalized args, command, text, token estimate).
- `extensions/lib/settings.ts` — pure settings resolve (env > persisted >
  defaults) plus thin disk adapters for the settings file.
- `extensions/lib/tool-log.ts` — tool-log record shape, parsing, aggregation,
  and waste detection. Pure: callers own the file and session counters.
- `extensions/lib/report.ts` — shared report helper: multi-line notification
  with a stderr fallback, used by the report commands of both extensions.
- `extensions/lib/compaction-registry.ts` — toolCallId handoff so tool-logger
  records original sizes when token-saver rewrites content.

## Dependencies

- `shell-quote` — quote-aware parsing of shell commands for the taxonomy's
  segment splitting. The only runtime dependency.

## Tests

```sh
npm test
```

## Install

```sh
cd ~/Projects/pi-agent-config && npm install
git config core.hooksPath .githooks   # pre-commit runs the test suite
```

Symlink the extensions into pi's auto-loaded extensions directory (relative
imports resolve against the repo path):

```sh
ln -sfn ~/Projects/pi-agent-config/extensions/tool-logger.ts \
  ~/.pi/agent/extensions/tool-logger.ts
ln -sfn ~/Projects/pi-agent-config/extensions/token-saver-report.ts \
  ~/.pi/agent/extensions/token-saver-report.ts
```

Then run `/reload` in pi.

## Bundling for other environments

The `dist/` bundles are self-contained (`shell-quote` inlined, no external
imports), so other pi installs need no repo and no `node_modules`:

```sh
npm run bundle                      # build dist/
npm run install-extensions          # -> ~/.pi/agent/extensions
node scripts/install-extensions.mjs /path/to/other/.pi/agent/extensions
```

pi loads `*.js` from its extensions directory, so copying `dist/tool-logger.js`
and `dist/token-saver-report.js` is also enough by hand. The install script
skips a bundle when a same-named `.ts` source already sits in the target
(source mode and bundles would both load and double every tool result).

Projects that want the shared modules (compaction, command taxonomy, settings,
log analysis, savings ledger) without pi can import the library bundle:

```js
import { classifyCommand, compactToolResult } from "./dist/pi-agent-config-lib.js";
```

`dist/` is gitignored build output — re-run `npm run bundle` after source
changes.
