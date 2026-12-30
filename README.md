# pi-agent-config

Personal pi coding-agent extensions.

## Extensions

- `extensions/tool-logger.ts` — logs tool-call output size/tokens/cost to
  `~/.pi/agent/tool-log.jsonl`, shows the active model in the status bar, and
  provides `/tk-log`, `/tk-waste`, and `/tk-cost`. In token-saver ACTIVE mode it
  still records original output sizes (via `lib/compaction-registry.ts`) plus
  `compactedTokens`.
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
    (heuristic) savings in report mode.

## Shared modules

- `extensions/lib/compaction.ts` — pure compaction helpers + thresholds.
- `extensions/lib/compaction-registry.ts` — toolCallId handoff so tool-logger
  records original sizes when token-saver rewrites content.

## Tests

```sh
npm test
```

## Install

Symlink the extensions into pi's auto-loaded extensions directory (relative
imports resolve against the repo path):

```sh
ln -sfn ~/Projects/pi-agent-config/extensions/tool-logger.ts \
  ~/.pi/agent/extensions/tool-logger.ts
ln -sfn ~/Projects/pi-agent-config/extensions/token-saver-report.ts \
  ~/.pi/agent/extensions/token-saver-report.ts
```

Then run `/reload` in pi.
