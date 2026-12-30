// compaction.ts
//
// Pure output-compaction helpers shared by token-saver-report.ts (and testable
// without the pi runtime). No pi imports here.

export const CHARS_PER_TOKEN = 4;

export interface CompactionThresholds {
  readHead: number;
  readSig: number;
  grepPerFile: number;
  grepLineLen: number;
  grepMaxFiles: number;
  grepMaxTotal: number;
  lsMax: number;
  findListMax: number;
}

export const DEFAULT_THRESHOLDS: CompactionThresholds = {
  readHead: 50,
  readSig: 60,
  grepPerFile: 15,
  grepLineLen: 160,
  grepMaxFiles: 20,
  grepMaxTotal: 100,
  lsMax: 40,
  findListMax: 50,
};

export function estimateTokens(chars: number): number {
  return Math.max(0, Math.round(chars / CHARS_PER_TOKEN));
}

/** Split a shell command into simple segments (rough, quote-unaware). */
export function splitSegments(command: string): string[] {
  return command
    .split(/\s*(?:;|&&|\|\||\||\n)\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Normalize a command into a stable report key (e.g. `rg`, `git status`). */
export function commandKey(command: string, toolName?: string): string {
  if (toolName && toolName !== "bash") return toolName;
  const segments = splitSegments(command);
  const primary =
    segments.find((s) => !/^(cd|pushd|popd|export|set|source|\.|env)\b/.test(s)) ?? segments[0] ?? "";
  if (!primary) return "bash";
  const tokens = primary.replace(/^(?:sudo|command|time)\s+/, "").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "bash";
  const first = tokens[0].split("/").pop() ?? tokens[0];
  if (["git", "gh", "docker", "npm", "npx", "pnpm", "yarn", "bun", "systemctl", "pacman", "kubectl"].includes(first) && tokens[1]) {
    return `${first} ${tokens[1]}`.slice(0, 30);
  }
  return first.slice(0, 30);
}

// ---------- read ----------

const SIG_PATTERN =
  /(^\s*(?:public|private|protected|export|async|const|let|function|def|class|struct|impl|fn|interface|type|enum|case|static|func|var|val|fun|using|namespace|package|import|from)\b)|[{(]\s*$/;
const IMPORT_PATTERN = /^\s*(?:import\b|from\s+.*\bimport\b|#include\b)/;

function omittedRanges(shown: boolean[]): string {
  const ranges: string[] = [];
  let start = -1;
  for (let i = 0; i <= shown.length; i++) {
    const isShown = i < shown.length ? shown[i] : true;
    if (!isShown && start === -1) start = i;
    else if (isShown && start !== -1) {
      const from = start + 1;
      const to = i;
      ranges.push(from === to ? `${from}` : `${from}-${to}`);
      start = -1;
    }
  }
  return ranges.join(", ");
}

// Compact a `read` result: keep the head, list signature lines from the rest,
// and report exact omitted line ranges so the model can fetch them with
// offset/limit. Imports are excluded from the signature list.
export function compactRead(
  text: string,
  maxHeadLines = DEFAULT_THRESHOLDS.readHead,
  maxSigLines = DEFAULT_THRESHOLDS.readSig,
): string {
  const lines = text.split("\n");
  if (lines.length <= maxHeadLines + 8) return text;

  const head = lines.slice(0, maxHeadLines);
  const rest = lines.slice(maxHeadLines);
  const shown = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < Math.min(maxHeadLines, lines.length); i++) shown[i] = true;

  const sigs: { idx: number; text: string }[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rest.length && sigs.length < maxSigLines; i++) {
    const line = rest[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.startsWith("<!--")) continue;
    if (IMPORT_PATTERN.test(line)) continue;
    if (!SIG_PATTERN.test(line) || line.length > 200) continue;
    const key = trimmed.replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    const idx = maxHeadLines + i;
    sigs.push({ idx, text: line.trimEnd() });
    shown[idx] = true;
  }

  const omittedCount = shown.filter((s) => !s).length;
  const out: string[] = [];
  out.push(`# read: ${lines.length} lines total. Showing head (${maxHeadLines}) + ${sigs.length} signatures:`);
  out.push(...head.map((l) => l.replace(/\s+$/, "")));
  if (sigs.length > 0) {
    out.push(`# --- signatures in lines ${maxHeadLines + 1}..${lines.length} ---`);
    out.push(...sigs.map((s) => s.text));
  }
  const ranges = omittedRanges(shown);
  if (omittedCount > 0) {
    out.push(`# ... [truncated: ${omittedCount} lines omitted (${ranges}). Use read with offset/limit for specific sections]`);
  }
  return out.join("\n");
}

// ---------- grep ----------

// Compact a `grep`/`rg` result: group by file, cap matches per file and
// globally, truncate long lines, and summarize omitted files/matches.
export function compactGrep(
  text: string,
  maxPerFile = DEFAULT_THRESHOLDS.grepPerFile,
  maxLineLen = DEFAULT_THRESHOLDS.grepLineLen,
  maxFiles = DEFAULT_THRESHOLDS.grepMaxFiles,
  maxTotal = DEFAULT_THRESHOLDS.grepMaxTotal,
): string {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return text;

  const groups = new Map<string, string[]>();
  const ungrouped: string[] = [];
  const fileRe = /^([^\s:]+):\d+:/;
  for (const line of lines) {
    const m = line.match(fileRe);
    if (m) {
      const file = m[1];
      if (!groups.has(file)) groups.set(file, []);
      groups.get(file)!.push(line);
    } else {
      ungrouped.push(line);
    }
  }

  const truncate = (l: string) => (l.length > maxLineLen ? l.slice(0, maxLineLen) + "…" : l);
  const out: string[] = [];

  if (groups.size > 0) {
    const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    let shownFiles = 0;
    let shownTotal = 0;
    let omittedFiles = 0;
    let omittedMatches = 0;
    for (const [file, matches] of sorted) {
      const remainingTotal = maxTotal - shownTotal;
      if (shownFiles >= maxFiles || remainingTotal <= 0) {
        omittedFiles += 1;
        omittedMatches += matches.length;
        continue;
      }
      const take = Math.min(maxPerFile, remainingTotal, matches.length);
      if (take <= 0) {
        omittedFiles += 1;
        omittedMatches += matches.length;
        continue;
      }
      out.push(`## ${file} (${matches.length} matches)`);
      out.push(...matches.slice(0, take).map((l) => "  " + truncate(l)));
      if (matches.length > take) out.push(`  ... +${matches.length - take} more in ${file}`);
      shownFiles += 1;
      shownTotal += take;
    }
    if (omittedFiles > 0) {
      out.push(`# ... +${omittedFiles} more files with ${omittedMatches} matches omitted (narrow the search or raise TK_GREP_MAX_FILES/TK_GREP_MAX_TOTAL)`);
    }
  } else {
    const cap = Math.max(1, maxTotal);
    out.push(...lines.slice(0, cap).map(truncate));
    if (lines.length > cap) out.push(`# ... +${lines.length - cap} more matches omitted`);
  }

  if (ungrouped.length > 0) {
    const cap = Math.min(5, ungrouped.length);
    out.push(...ungrouped.slice(0, cap).map((l) => "# " + truncate(l)));
    if (ungrouped.length > cap) out.push(`# ... +${ungrouped.length - cap} more non-file matches omitted`);
  }
  return out.join("\n");
}

// ---------- find ----------

// Compact a `find` result: keep individual paths for moderate result sets,
// otherwise group by directory with counts.
export function compactFind(text: string, listMax = DEFAULT_THRESHOLDS.findListMax): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length <= listMax) return text;
  const byDir = new Map<string, number>();
  for (const line of lines) {
    const idx = line.lastIndexOf("/");
    const dir = idx > 0 ? line.slice(0, idx) : ".";
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  const out: string[] = [`# find: ${lines.length} results grouped by directory (top 40)`];
  const sorted = [...byDir.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [dir, count] of sorted.slice(0, 40)) out.push(`  ${dir || "."}  (${count})`);
  if (sorted.length > 40) out.push(`  ... +${sorted.length - 40} more directories`);
  out.push(`# [truncated: list individual paths with 'find' + tighter pattern if needed]`);
  return out.join("\n");
}

// ---------- ls ----------

// Compact an `ls`/`tree` result: classify dirs/files, cap listing.
export function compactLs(text: string, maxEntries = DEFAULT_THRESHOLDS.lsMax): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  const body = lines.filter((l) => !/^total\s+\d+$/.test(l));
  if (body.length <= maxEntries) return text;

  const dirs: string[] = [];
  const files: string[] = [];
  const other: string[] = [];
  for (const line of body) {
    const name = line.split(/\s+/).pop() ?? line;
    if (/^d[rwxStTs-]{9}/.test(line) || name.endsWith("/")) dirs.push(name);
    else if (/^[.-]+$/.test(name) || /^l[rwxStTs-]{9}/.test(line)) other.push(name);
    else files.push(name);
  }
  const out: string[] = [`# ls: ${body.length} entries. Dirs: ${dirs.length}, files: ${files.length}`];
  if (dirs.length) out.push(`Dirs: ${dirs.slice(0, 20).join(", ")}${dirs.length > 20 ? ", …" : ""}`);
  if (files.length) out.push(`Files: ${files.slice(0, maxEntries).join(", ")}${files.length > maxEntries ? ", …" : ""}`);
  if (other.length) out.push(`Other: ${other.slice(0, 10).join(", ")}${other.length > 10 ? ", …" : ""}`);
  out.push(`# [truncated. Use ls <dir> to drill in]`);
  return out.join("\n");
}

// ---------- generic head/tail + selected-lines helpers ----------

export function compactHeadTail(text: string, headLines: number, tailLines: number, label: string): string {
  const lines = text.split("\n");
  if (lines.length <= headLines + tailLines + 5) return text;
  const head = lines.slice(0, headLines);
  const tail = lines.slice(lines.length - tailLines);
  const omitted = lines.length - headLines - tailLines;
  return [
    `# ${label}: ${lines.length} lines total. Showing first ${headLines} + last ${tailLines}:`,
    ...head,
    `# ... ${omitted} lines omitted ...`,
    ...tail,
  ].join("\n");
}

function renderSelectedLines(lines: string[], indices: number[], note: string): string {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const out: string[] = [note];
  let prev = -1;
  for (const idx of sorted) {
    if (idx > prev + 1) out.push(`# ... ${idx - prev - 1} lines omitted ...`);
    out.push(lines[idx]);
    prev = idx;
  }
  if (prev < lines.length - 1) out.push(`# ... ${lines.length - 1 - prev} lines omitted ...`);
  return out.join("\n");
}

// Keep failure lines + summary + tail for test runners / linters.
export function compactTestOutput(text: string, maxLines = 120): string {
  const lines = text.split("\n");
  const failureRe = /(fail|error|exception|✗|✘|✖|not ok|FAILED|AssertionError)/i;
  const summaryRe = /(passing|failing|passed|failed|tests?|suites?|exit code|exited with code)/i;
  const selected: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() && (failureRe.test(lines[i]) || summaryRe.test(lines[i]))) selected.push(i);
  }
  // Always include the trailing lines (summary / exit status).
  for (let i = Math.max(0, lines.length - 15); i < lines.length; i++) selected.push(i);
  if (selected.length === 0) {
    return compactHeadTail(text, 20, 20, "test output");
  }
  const unique = [...new Set(selected)].sort((a, b) => a - b);
  let kept = unique;
  if (unique.length > maxLines) {
    // Prefer failures near the end plus the very tail.
    kept = [...unique.slice(0, Math.max(1, maxLines - 20)), ...unique.slice(unique.length - 20)];
    kept = [...new Set(kept)].sort((a, b) => a - b);
  }
  return renderSelectedLines(lines, kept, `# test output: ${lines.length} lines, showing ${kept.length} failure/summary lines:`);
}

// Keep the trailing error/exit lines from the original output even after
// compaction.
function preserveErrorTail(original: string, compacted: string): string {
  const origLines = original.split("\n").map((l) => l.trimEnd());
  const tailMatches = origLines
    .slice(Math.max(0, origLines.length - 10))
    .filter((l) => l.trim() && /(exit code|exited with code|^error\b|^fatal:|^Traceback|^panic:|FAILED|AssertionError)/i.test(l.trim()));
  if (tailMatches.length === 0) return compacted;
  const compactSet = new Set(compacted.split("\n").map((l) => l.trimEnd()));
  const missing = tailMatches.filter((l) => !compactSet.has(l));
  if (missing.length === 0) return compacted;
  return `${compacted}\n# --- preserved error/exit lines ---\n${missing.join("\n")}`;
}

// ---------- bash ----------

const TEST_COMMAND_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|npx\s+(?:mocha|jest|vitest)\b|node\s+--test\b|pytest\b|cargo\s+test\b|go\s+test\b|ruff\s+check\b|mocha\b|jest\b|vitest\b)/;

function primarySegment(command: string): string {
  const segments = splitSegments(command);
  return segments.find((s) => !/^(cd|pushd|popd|export|set|source|\.|env)\b/.test(s)) ?? segments[0] ?? "";
}

// Safe subset of bash compaction: only commands whose output structure we
// understand. Never touches errors or small outputs, and preserves trailing
// error/exit lines.
export function compactBash(
  command: string,
  text: string,
  isError: boolean,
  thresholds: CompactionThresholds = DEFAULT_THRESHOLDS,
): string | null {
  if (isError) return null;
  if (text.length < 1200) return null; // ~300 tokens minimum

  const primary = primarySegment(command).replace(/^(?:sudo|command|time)\s+/, "");
  let compacted: string | null = null;

  if (/^(rg|ripgrep|grep|egrep|fgrep|ack|ag)\b/.test(primary)) {
    compacted = compactGrep(text, thresholds.grepPerFile, thresholds.grepLineLen, thresholds.grepMaxFiles, thresholds.grepMaxTotal);
  } else if (/^(find|fd)\b/.test(primary)) {
    compacted = compactFind(text, thresholds.findListMax);
  } else if (/^ls\b/.test(primary)) {
    compacted = compactLs(text, thresholds.lsMax);
  } else if (/^tree\b/.test(primary)) {
    compacted = compactHeadTail(text, 60, 10, "tree");
  } else if (/^git\s+status\b/.test(primary)) {
    compacted = compactHeadTail(text, 60, 8, "git status");
  } else if (/^git\s+(diff|show)\b/.test(primary)) {
    compacted = compactHeadTail(text, 60, 20, "git diff");
  } else if (/^git\s+log\b/.test(primary)) {
    compacted = compactHeadTail(text, 30, 5, "git log");
  } else if (TEST_COMMAND_RE.test(primary)) {
    compacted = compactTestOutput(text);
  }

  if (!compacted || compacted.length >= text.length) return null;
  return preserveErrorTail(text, compacted);
}
