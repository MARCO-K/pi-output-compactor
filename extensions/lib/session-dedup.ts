// session-dedup.ts
//
// Session-scoped dedup registry (sqz-style): an exact repeat of tool output
// becomes a short reference instead of a full re-delivery. The cache never
// pretends to span sessions, and content stays reproducible from disk or
// command — so the reference's recovery hint is honest.
//
// Loop safety: a referenced duplicate is *released* — the next occurrence of
// the same content comes back in full. A deliberate re-request therefore
// always gets the content, and incidental repeats keep saving tokens.

import { createHash } from "node:crypto";
import { estimateTokens } from "./compaction.ts";

/** Below this many tokens, the reference costs more than it saves. */
export const MIN_DEDUP_TOKENS = 100;

/** Cap on tracked outputs; oldest entries evict first. */
const MAX_ENTRIES = 1000;

export interface DuplicateHit {
  /** 1-based index of the first occurrence within the session. */
  firstSeenIndex: number;
  /** Tokens of the duplicated content. */
  tokens: number;
}

export type DedupVerdict = { duplicate: false } | { duplicate: true; hit: DuplicateHit };

export class SessionDedup {
  private seen = new Map<string, { index: number; chars: number; referenced: boolean }>();
  private nextIndex = 1;

  /**
   * Inspect text for this session.
   * - unseen: recorded, verdict new.
   * - seen, not yet referenced, above the token gate: marked referenced,
   *   verdict duplicate (the caller issues the reference).
   * - seen but below the gate, or already referenced once: verdict
   *   not-duplicate — deliver in full (the second case is the release).
   */
  check(text: string, minTokens = MIN_DEDUP_TOKENS): DedupVerdict {
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const existing = this.seen.get(hash);
    if (existing) {
      if (existing.referenced) return { duplicate: false };
      const tokens = estimateTokens(existing.chars);
      if (tokens < minTokens) return { duplicate: false };
      existing.referenced = true;
      return { duplicate: true, hit: { firstSeenIndex: existing.index, tokens } };
    }
    if (this.seen.size >= MAX_ENTRIES) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(hash, { index: this.nextIndex++, chars: text.length, referenced: false });
    return { duplicate: false };
  }

  /** Reset between sessions — references never span sessions. */
  clear(): void {
    this.seen.clear();
    this.nextIndex = 1;
  }
}

/** The reference line the model sees instead of a duplicated output. */
export function dedupReference(hit: DuplicateHit): string {
  return `# [token-saver] duplicate of result #${hit.firstSeenIndex} (~${hit.tokens.toLocaleString()} tok) from this session — content unchanged; re-read the file or re-run the command to get it in full again.`;
}