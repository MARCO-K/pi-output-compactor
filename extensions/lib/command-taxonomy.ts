// command-taxonomy.ts
//
// The one place that answers "what kind of command is this?". Compaction
// (which outputs we understand), savings estimation (what fraction of the
// output survives), waste detection (which scans are broad), and report keying
// (how commands are grouped) all consume this module's classification, so the
// four consumers cannot drift apart.

import { parse } from "shell-quote";

const SEGMENT_SEPARATORS = new Set(["&&", "||", ";", "|"]);

/** Split a command on newlines that sit outside quotes/escapes. */
function splitUnquotedNewlines(command: string): string[] {
  const lines: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const ch of command) {
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch as "'" | '"';
      cur += ch;
      continue;
    }
    if (ch === "\n") {
      lines.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  lines.push(cur);
  return lines;
}

/** Split one line into segments on shell separators, respecting quotes. */
function segmentLine(line: string): string[] {
  let tokens: unknown[];
  try {
    tokens = parse(line);
  } catch {
    // Unparseable input: keep the whole line as one segment (conservative).
    const t = line.trim();
    return t ? [t] : [];
  }
  const segments: string[] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    const op =
      typeof tok === "object" && tok !== null && "op" in tok
        ? String((tok as { op: unknown }).op)
        : null;
    if (op !== null && SEGMENT_SEPARATORS.has(op)) {
      if (cur.length > 0) segments.push(cur.join(" "));
      cur = [];
    } else if (typeof tok === "string") {
      cur.push(tok);
    }
  }
  if (cur.length > 0) segments.push(cur.join(" "));
  return segments;
}

/** Split a shell command into segments on ; && || | and newlines, respecting quotes. */
export function splitSegments(command: string): string[] {
  const segments: string[] = [];
  for (const line of splitUnquotedNewlines(command)) {
    for (const seg of segmentLine(line)) {
      const trimmed = seg.trim();
      if (trimmed.length > 0) segments.push(trimmed);
    }
  }
  return segments;
}

/** The segment that decides what the command does (skips cd/export/env noise). */
export function primarySegment(command: string): string {
  const segments = splitSegments(command);
  return segments.find((s) => !/^(cd|pushd|popd|export|set|source|\.|env)\b/.test(s)) ?? segments[0] ?? "";
}

export type CommandKind =
  | "grep"
  | "find"
  | "ls"
  | "tree"
  | "cat"
  | "git-status"
  | "git-diff"
  | "git-log"
  | "git-mutating"
  | "test"
  | "docker-ps"
  | "other";

const TEST_COMMAND_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|npx\s+(?:mocha|jest|vitest)\b|node\s+--test\b|pytest\b|cargo\s+test\b|go\s+test\b|ruff\s+check\b|mocha\b|jest\b|vitest\b)/;

// Global git flags that consume the next token as their value.
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/** Strip leading env-var assignments and wrapper commands (sudo/command/time
 * with optional flags; value-taking flags like -u consume one more token).
 * Subshells and wrapped commands (xargs, sh -c) are parsing territory and stay
 * as-is — they classify as "other". */
function stripWrappers(segment: string): string {
  let s = segment.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const next = s
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "")
      .replace(/^(?:sudo|command|time)\s+(?:-\S+\s+)*(?:-u|-g|--user|--group)\s+\S+\s*/, "")
      .replace(/^(?:sudo|command|time)\s+(?:-\S+\s+)*/, "");
    if (next !== s) {
      s = next;
      changed = true;
    }
  }
  return s;
}

/** The first non-flag token after `git`, skipping global flags and their
 * values (`git -C /repo status` → "status"). Null when there is none. */
function gitSubcommand(tokens: string[]): string | null {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("-")) return t;
    if (GIT_VALUE_FLAGS.has(t)) i += 1;
  }
  return null;
}

/** Classify a single command segment (env assignments and wrapper commands
 * like sudo are stripped first; git subcommands are found after global flags). */
export function classifySegment(segment: string): CommandKind {
  const s = stripWrappers(segment);
  if (!s) return "other";
  const tokens = s.split(/\s+/);
  if (tokens[0] === "git") {
    const sub = gitSubcommand(tokens);
    if (sub === "status") return "git-status";
    if (sub === "diff" || sub === "show") return "git-diff";
    if (sub === "log") return "git-log";
    if (sub === "add" || sub === "commit" || sub === "push" || sub === "pull") return "git-mutating";
    return "other";
  }
  if (/^(rg|ripgrep|grep|egrep|fgrep|ack|ag)\b/.test(s)) return "grep";
  if (/^(find|fd)\b/.test(s)) return "find";
  if (/^ls\b/.test(s)) return "ls";
  if (/^tree\b/.test(s)) return "tree";
  if (/^(cat|read|head|tail|bat|type)\s/.test(s)) return "cat";
  if (TEST_COMMAND_RE.test(s)) return "test";
  if (/^docker\s+ps\b/.test(s)) return "docker-ps";
  return "other";
}

/** Classify a whole command by its primary segment. */
export function classifyCommand(command: string): CommandKind {
  return classifySegment(primarySegment(command));
}

export interface KindRule {
  /** Fraction of output chars expected to survive compaction. */
  ratio: number;
  /** Below this many output chars, estimation is skipped. */
  minChars: number;
}

/** Per-kind savings estimate used by the report-mode estimate. */
export const ESTIMATION_RULES: Partial<Record<CommandKind, KindRule>> = {
  grep: { ratio: 0.25, minChars: 80 },
  find: { ratio: 0.12, minChars: 80 },
  ls: { ratio: 0.12, minChars: 80 },
  tree: { ratio: 0.12, minChars: 80 },
  cat: { ratio: 0.1, minChars: 120 },
  "git-status": { ratio: 0.08, minChars: 60 },
  "git-diff": { ratio: 0.3, minChars: 100 },
  "git-log": { ratio: 0.15, minChars: 40 },
  "git-mutating": { ratio: 0.05, minChars: 20 },
  test: { ratio: 0.15, minChars: 80 },
  "docker-ps": { ratio: 0.4, minChars: 60 },
};

/** True when a segment is a broad recursive scan (find /, ls -R, find . -name "*"). */
export function isBroadScan(segment: string): boolean {
  return /^(?:sudo\s+)?(?:find\s+\/(?:\s|$)|ls\s+-[a-zA-Z]*R|find\s+\.\s+.*-name\s+["']?\*)/.test(segment.trim());
}

/** Normalize a command into a stable report key (e.g. `rg`, `git status`). */
export function commandKey(command: string, toolName?: string): string {
  if (toolName && toolName !== "bash") return toolName;
  const primary = primarySegment(command);
  if (!primary) return "bash";
  const tokens = primary.replace(/^(?:sudo|command|time)\s+/, "").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "bash";
  const first = tokens[0].split("/").pop() ?? tokens[0];
  if (["git", "gh", "docker", "npm", "npx", "pnpm", "yarn", "bun", "systemctl", "pacman", "kubectl"].includes(first) && tokens[1]) {
    return `${first} ${tokens[1]}`.slice(0, 30);
  }
  return first.slice(0, 30);
}