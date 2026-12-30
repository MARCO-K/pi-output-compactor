// lib/index.ts — the public surface of the shared modules, bundled into
// dist/pi-output-compactor-lib.js for other environments and projects.
// Everything here is pure (no pi runtime); consumers get one import.

export * from "./compaction.ts";
export * from "./command-taxonomy.ts";
export * from "./compaction-policy.ts";
export * from "./compaction-registry.ts";
export * from "./output-cache.ts";
export * from "./report.ts";
export * from "./session-dedup.ts";
export * from "./settings.ts";
export * from "./savings-ledger.ts";
export * from "./tool-events.ts";
export * from "./tool-log.ts";