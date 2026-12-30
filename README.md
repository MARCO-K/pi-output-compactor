# pi-agent-config

Personal pi coding-agent extensions.

## Extensions

- `extensions/tool-logger.ts` — logs tool-call output size/tokens/cost to
  `~/.pi/agent/tool-log.jsonl`, shows the active model in the status bar, and
  provides `/tk-log`, `/tk-waste`, and `/tk-cost`.

## Install

Symlink the extension into pi's auto-loaded extensions directory:

```sh
ln -sfn ~/Projects/pi-agent-config/extensions/tool-logger.ts \
  ~/.pi/agent/extensions/tool-logger.ts
```
