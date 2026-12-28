#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-codex-disconnect-"));

try {
  const modulePath = path.join(tempRoot, "codex-discovery.mjs");
  await build({
    entryPoints: [
      path.join(rootDir, "server", "adapters", "codex", "discovery.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: modulePath,
  });
  const discovery = await import(pathToFileURL(modulePath).href);
  const removed = await discovery.disconnectManagedCodex();
  process.stdout.write(
    removed
      ? "Removed plugin-managed Codex CLI discovery links.\n"
      : "No plugin-managed Codex CLI discovery link was found; nothing changed.\n",
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
