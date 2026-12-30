// Bundle the extensions and the lib surface into self-contained dist files.
// The bundles inline shell-quote and carry no external imports, so they run
// in any pi install without node_modules.
//
//   npm run bundle
//
// Outputs:
//   dist/token-saver-report.js   — extension bundle (pi loads *.js)
//   dist/tool-logger.js          — extension bundle
//   dist/pi-output-compactor-lib.js — the shared-module surface (pure, no pi)

import { build } from "esbuild";
import { mkdir } from "node:fs/promises";

const common = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node18",
  logLevel: "warning",
  // esbuild strips ordinary comments; the banner keeps the lineage credit
  // visible at the top of every bundle.
  banner: {
    js: `// pi-output-compactor
// Lineage: part of the holocen/pi-token-trimmer family of slim pi
// extensions (MIT, by @holocen) — https://github.com/holocen/pi-token-trimmer
// Compaction approach is "RTK-style" after rtk-ai/rtk (Apache-2.0) —
// https://github.com/rtk-ai/rtk
`,
  },
};

await mkdir("dist", { recursive: true });

const targets = [
  ["extensions/token-saver-report.ts", "dist/token-saver-report.js"],
  ["extensions/tool-logger.ts", "dist/tool-logger.js"],
  ["extensions/lib/index.ts", "dist/pi-output-compactor-lib.js"],
];

for (const [entryPoints, outfile] of targets) {
  await build({ ...common, entryPoints: [entryPoints], outfile });
  console.log(`bundled ${outfile}`);
}