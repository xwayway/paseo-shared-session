#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

if (process.platform !== "darwin") {
  console.error("Desktop 集成卸载器目前只支持 macOS。");
  process.exit(1);
}

const label = "com.paseo.shared-session.broker";
const uid = typeof process.getuid === "function" ? process.getuid() : 0;
const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
const programPath = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Paseo Shared Sessions",
  "broker-daemon.mjs",
);

spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "inherit" });
spawnSync("/bin/launchctl", ["unsetenv", "CODEX_APP_SERVER_WS_URL"], { stdio: "inherit" });
await unlink(plistPath).catch(() => undefined);
await unlink(programPath).catch(() => undefined);
console.log("已移除 Shared Sessions 的后台 broker 和全局 Desktop 环境变量。");
