import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(
  rootDir,
  "server",
  "adapters",
  "codex",
  "generated",
);
const outputPath = path.join(outputDir, "cli-launcher.mjs");

await mkdir(outputDir, { recursive: true });
await build({
  entryPoints: [
    path.join(rootDir, "server", "adapters", "codex", "cli-launcher.ts"),
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: outputPath,
  banner: {
    js: "#!/usr/bin/env node",
  },
});
await chmod(outputPath, 0o755);
console.log(`Generated ${path.relative(rootDir, outputPath)}`);
