// Copy the bundled extensions into a pi extensions directory.
//
//   npm run install-extensions                -> ~/.pi/agent/extensions
//   node scripts/install-extensions.mjs DIR   -> DIR
//
// Guard: if a same-named .ts file already exists in the target (source mode,
// e.g. a symlink into this repo), the bundle is skipped — pi would load both
// and double every tool result.

import { cp, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const target = process.argv[2] ?? join(homedir(), ".pi", "agent", "extensions");
const files = ["token-saver-report.js", "tool-logger.js"];

await mkdir(target, { recursive: true });
const existing = new Set(await readdir(target));

for (const file of files) {
  const tsTwin = file.replace(/\.js$/, ".ts");
  if (existing.has(tsTwin)) {
    console.error(`skip ${file}: ${tsTwin} already present in ${target} (source mode) — both would load twice.`);
    continue;
  }
  await cp(join("dist", file), join(target, file));
  console.log(`installed ${join(target, file)}`);
}