// savings-ledger.ts
//
// Pure savings accounting + rendering for token-saver. The ledger observes one
// entry per tool result and keeps per-command aggregates and totals;
// formatReport/formatFooter turn a summary into the lines /tk-save and the
// status bar show. No pi state lives here — the extension passes the mode in.

export interface LedgerEntry {
  /** Report key (commandKey output), e.g. "git status". */
  key: string;
  outputTokens: number;
  estimatedSavedTokens: number;
  actualSavedTokens: number;
  compacted: boolean;
}

export interface CommandAggregate {
  calls: number;
  outputTokens: number;
  estimatedSavedTokens: number;
  actualSavedTokens: number;
  compactedCalls: number;
}

export interface LedgerSummary {
  outputTokens: number;
  estimatedSavedTokens: number;
  actualSavedTokens: number;
  compactedCalls: number;
  byCommand: Map<string, CommandAggregate>;
}

export class SavingsLedger {
  private byCommand = new Map<string, CommandAggregate>();
  private outputTokens = 0;
  private estimatedSavedTokens = 0;
  private actualSavedTokens = 0;
  private compactedCalls = 0;

  observe(entry: LedgerEntry): void {
    const agg = this.byCommand.get(entry.key) ?? {
      calls: 0,
      outputTokens: 0,
      estimatedSavedTokens: 0,
      actualSavedTokens: 0,
      compactedCalls: 0,
    };
    agg.calls += 1;
    agg.outputTokens += entry.outputTokens;
    agg.estimatedSavedTokens += entry.estimatedSavedTokens;
    agg.actualSavedTokens += entry.actualSavedTokens;
    if (entry.compacted) agg.compactedCalls += 1;
    this.byCommand.set(entry.key, agg);

    this.outputTokens += entry.outputTokens;
    this.estimatedSavedTokens += entry.estimatedSavedTokens;
    this.actualSavedTokens += entry.actualSavedTokens;
    if (entry.compacted) this.compactedCalls += 1;
  }

  summary(): LedgerSummary {
    return {
      outputTokens: this.outputTokens,
      estimatedSavedTokens: this.estimatedSavedTokens,
      actualSavedTokens: this.actualSavedTokens,
      compactedCalls: this.compactedCalls,
      byCommand: this.byCommand,
    };
  }
}

/** Status-bar footer line, or null when nothing has been measured yet. */
export function formatFooter(summary: LedgerSummary, active: boolean): string | null {
  if (summary.outputTokens <= 0) return null;
  const total = summary.outputTokens.toLocaleString();
  if (active) {
    const pct = (summary.actualSavedTokens / summary.outputTokens) * 100;
    return `[ACTIVE] saved ${summary.actualSavedTokens.toLocaleString()} tok actual (${pct.toFixed(0)}% of ${total}; potential ${summary.estimatedSavedTokens.toLocaleString()})`;
  }
  const pct = (summary.estimatedSavedTokens / summary.outputTokens) * 100;
  return `[report] ${summary.estimatedSavedTokens.toLocaleString()} tok potential savings (${pct.toFixed(0)}% of ${total})`;
}

/** Full /tk-save report lines. Assumes summary.outputTokens > 0. */
export function formatReport(summary: LedgerSummary, active: boolean): string[] {
  const lines: string[] = [];
  lines.push(`Mode: ${active ? "ACTIVE (rewriting)" : "report (read-only)"}`);
  lines.push(`Output tokens measured: ${summary.outputTokens.toLocaleString()}`);
  if (active) {
    const actualPct = (summary.actualSavedTokens / summary.outputTokens) * 100;
    const estPct = (summary.estimatedSavedTokens / summary.outputTokens) * 100;
    lines.push(`Actual tokens saved: ${summary.actualSavedTokens.toLocaleString()} (${actualPct.toFixed(1)}%) across ${summary.compactedCalls} compacted calls`);
    lines.push(`Potential savings (estimated): ${summary.estimatedSavedTokens.toLocaleString()} (${estPct.toFixed(1)}%)`);
  } else {
    const estPct = (summary.estimatedSavedTokens / summary.outputTokens) * 100;
    lines.push(`Potential savings (estimated, nothing rewritten): ${summary.estimatedSavedTokens.toLocaleString()} (${estPct.toFixed(1)}%)`);
  }
  lines.push("");
  lines.push(active ? "By command (actual / estimated):" : "By command (potential savings):");
  const entries = [...summary.byCommand.entries()];
  entries.sort((a, b) =>
    active
      ? b[1].actualSavedTokens - a[1].actualSavedTokens || b[1].estimatedSavedTokens - a[1].estimatedSavedTokens
      : b[1].estimatedSavedTokens - a[1].estimatedSavedTokens,
  );
  for (const [cmd, agg] of entries) {
    if (active) {
      const actPct = agg.outputTokens > 0 ? (agg.actualSavedTokens / agg.outputTokens) * 100 : 0;
      const estPct = agg.outputTokens > 0 ? (agg.estimatedSavedTokens / agg.outputTokens) * 100 : 0;
      lines.push(
        `  ${cmd}  x${agg.calls} (${agg.compactedCalls} compacted)  actual ${agg.actualSavedTokens.toLocaleString()} tok (${actPct.toFixed(0)}%)  est ${agg.estimatedSavedTokens.toLocaleString()} tok (${estPct.toFixed(0)}%)`,
      );
    } else {
      const pct = agg.outputTokens > 0 ? (agg.estimatedSavedTokens / agg.outputTokens) * 100 : 0;
      lines.push(`  ${cmd}  x${agg.calls}  saved ${agg.estimatedSavedTokens.toLocaleString()} tok (${pct.toFixed(0)}%)`);
    }
  }
  lines.push("");
  lines.push(active ? "Active mode: read/grep/find/ls and safe bash outputs were compacted in context." : "Read-only: no outputs were rewritten.");
  lines.push("Token estimates use chars/4.");
  return lines;
}