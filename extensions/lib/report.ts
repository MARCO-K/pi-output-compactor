// report.ts
//
// Small shared reporting helper for the extensions' report commands: a
// multi-line notification with a stderr fallback when no UI is attached.

export interface ReportCtx {
  hasUI?: boolean;
  ui: { notify: (message: string, level?: string) => void };
}

// pi's ctx.ui.custom() expects a TUI component factory function, not an
// options object; a plain multi-line notification is the portable option.
export function report(ctx: ReportCtx, title: string, lines: string[]): void {
  const text = `${title}\n\n${lines.join("\n")}`;
  if (ctx.hasUI) {
    ctx.ui.notify(text, "info");
  } else {
    process.stderr.write(text + "\n");
  }
}