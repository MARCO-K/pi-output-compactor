// output-cache.ts
//
// Recoverable elision: when compaction drops lines, the original output is
// preserved to a session cache file and the compacted view points at it, so
// no compaction is ever irreversible. Best-effort throughout: a failed
// offload degrades to a pointerless compaction, never to a broken tool
// result.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/** Total cache ceiling; oldest files prune first past it. */
export const MAX_CACHE_BYTES = 20 * 1024 * 1024;

export function cacheDir(): string {
  return join(homedir(), ".pi", "agent", "tool-output-cache");
}

/** Stable, separator-free file name for a tool call. */
export function cacheFileName(toolCallId: string): string {
  const hash = createHash("sha256").update(toolCallId).digest("hex").slice(0, 16);
  return `${hash}.txt`;
}

/** The pointer line appended to a compacted view. */
export function offloadPointer(path: string, tokens: number): string {
  return `# [token-saver] full original output (~${tokens.toLocaleString()} tok) saved to ${path} — read it if the compacted view is not enough.`;
}

/** Write the original output, then prune the cache past the cap. Returns the
 * file path, or null when the offload failed (caller continues without it). */
export function writeOffloadedText(
  dir: string,
  toolCallId: string,
  text: string,
  maxBytes: number = MAX_CACHE_BYTES,
): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, cacheFileName(toolCallId));
    writeFileSync(file, text, "utf8");
    pruneCache(dir, maxBytes);
    return file;
  } catch {
    return null;
  }
}

function pruneCache(dir: string, maxBytes: number): void {
  try {
    const entries = readdirSync(dir).map((name) => {
      const path = join(dir, name);
      const st = statSync(path);
      return { path, size: st.size, mtime: st.mtimeMs };
    });
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const e of entries) {
      if (total <= maxBytes) break;
      try {
        rmSync(e.path);
        total -= e.size;
      } catch {
        // Best-effort pruning.
      }
    }
  } catch {
    // Best-effort pruning.
  }
}