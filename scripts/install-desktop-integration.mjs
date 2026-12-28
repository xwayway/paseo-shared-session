#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const label = "com.paseo.shared-session.broker";
const uid = typeof process.getuid === "function" ? process.getuid() : 0;
const domain = `gui/${uid}`;
const appSupportDir = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Paseo Shared Sessions",
);
const logDir = path.join(os.homedir(), "Library", "Logs", "Paseo Shared Sessions");
const programPath = path.join(appSupportDir, "broker-daemon.mjs");
const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
const prepareOnly = process.argv.includes("--prepare-only");

function xml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function runLaunchctl(args, allowFailure = false) {
  const result = spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(
      `launchctl ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result;
}

if (process.platform !== "darwin") {
  console.error("Desktop 集成安装器目前只支持 macOS。");
  process.exit(1);
}

await mkdir(appSupportDir, { recursive: true, mode: 0o700 });
await mkdir(logDir, { recursive: true, mode: 0o700 });
await mkdir(path.dirname(plistPath), { recursive: true });

const result = await build({
  entryPoints: [
    path.join(rootDir, "server", "adapters", "codex", "standalone-broker.ts"),
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  write: false,
  sourcemap: false,
  minify: false,
});
const output = result.outputFiles?.[0];
if (!output) throw new Error("esbuild produced no standalone broker output");
const temporaryProgramPath = `${programPath}.${process.pid}.tmp`;
await writeFile(temporaryProgramPath, output.text, { encoding: "utf8", mode: 0o700 });
await rename(temporaryProgramPath, programPath);

if (prepareOnly) {
  console.log(
    JSON.stringify(
      {
        prepared: true,
        restarted: false,
        programPath,
        note: "The running LaunchAgent keeps the previous code until it is restarted.",
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(programPath)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin")}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(path.join(logDir, "broker.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(logDir, "broker.err.log"))}</string>
</dict>
</plist>
`;
await writeFile(plistPath, plist, { encoding: "utf8", mode: 0o600 });

runLaunchctl(["bootout", `${domain}/${label}`], true);
await new Promise((resolve) => setTimeout(resolve, 300));
runLaunchctl(["bootstrap", domain, plistPath]);
runLaunchctl(["enable", `${domain}/${label}`], true);
runLaunchctl(["kickstart", "-k", `${domain}/${label}`]);

let endpoint = null;
for (let attempt = 0; attempt < 40; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  try {
    const state = JSON.parse(
      await readFile(
        path.join(os.tmpdir(), `paseo-shared-session-broker-${uid}.json`),
        "utf8",
      ),
    );
    if (state.mode === "standalone" && typeof state.url === "string") {
      endpoint = state.url;
      break;
    }
  } catch {
    // The agent is still starting.
  }
}
if (!endpoint) {
  throw new Error("Stable broker did not become ready. Check ~/Library/Logs/Paseo Shared Sessions.");
}

console.log(
  JSON.stringify(
    {
      installed: true,
      label,
      plistPath,
      programPath,
      brokerUrl: endpoint,
      launchdEnvironment: "CODEX_APP_SERVER_WS_URL",
    },
    null,
    2,
  ),
);
