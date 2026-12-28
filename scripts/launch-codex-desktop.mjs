#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const APP_CANDIDATES = [
  process.env.CODEX_DESKTOP_APP,
  "/Applications/ChatGPT.app",
  "/Applications/Codex.app",
].filter(Boolean);

function exists(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return fs.existsSync(filePath);
  }
}

function appExecutableName(appPath) {
  const plist = path.join(appPath, "Contents", "Info.plist");
  const result = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", plist], {
    encoding: "utf8",
  });
  if (result.status === 0) return result.stdout.trim();
  return path.basename(appPath, ".app");
}

function isProcessRunning(appPath, executableName) {
  const executablePath = path.join(appPath, "Contents", "MacOS", executableName);
  const result = spawnSync("ps", ["ax", "-o", "command="], { encoding: "utf8" });
  if (result.status !== 0) return false;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === executablePath || line.startsWith(`${executablePath} `));
}

function probeBroker(rawUrl) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      finish(false);
      return;
    }
    const request = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        timeout: 1_500,
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        },
      },
      () => finish(false),
    );
    request.on("upgrade", (_response, socket) => {
      socket.on("error", () => undefined);
      socket.destroy();
      finish(true);
    });
    request.on("timeout", () => {
      request.destroy();
      finish(false);
    });
    request.on("error", () => finish(false));
    request.end();
  });
}

function printHelp() {
  console.log(
    [
      "用法: node scripts/launch-codex-desktop.mjs [--dry-run] [--force-new]",
      "",
      "以 Shared Sessions broker 模式启动 Codex Desktop。",
      "  --dry-run    只检查环境和打印将要执行的 open 命令。",
      "  --force-new  即使普通 Desktop 已运行，也显式启动一个新实例。",
    ].join("\n"),
  );
}

const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  printHelp();
  process.exit(0);
}
if (process.platform !== "darwin") {
  console.error("该助手目前只支持 macOS。其他平台请读取 broker 状态并以等价的启动器注入 CODEX_APP_SERVER_WS_URL。");
  process.exit(1);
}
const appPath = APP_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!appPath) {
  console.error("找不到 ChatGPT.app 或 Codex.app；可通过 CODEX_DESKTOP_APP 指定完整路径。");
  process.exit(1);
}
const executableName = appExecutableName(appPath);
if (isProcessRunning(appPath, executableName) && !args.has("--force-new")) {
  console.error(
    `检测到 ${executableName} 已运行。请先从菜单退出旧实例，再执行此助手；脚本不会擅自关闭现有会话。` +
      "如确实需要并行实例，可加 --force-new。",
  );
  process.exit(1);
}

const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
const brokerStatePath = path.join(
  os.tmpdir(),
  `paseo-shared-session-broker-${uid}.json`,
);
let brokerUrl = null;
try {
  const state = JSON.parse(fs.readFileSync(brokerStatePath, "utf8"));
  if (
    typeof state.url === "string" &&
    state.url.startsWith("ws://127.0.0.1:") &&
    Number.isInteger(state.pid)
  ) {
    try {
      process.kill(state.pid, 0);
      brokerUrl = state.url;
    } catch {
      brokerUrl = null;
    }
  }
} catch {
  brokerUrl = null;
}
if (!brokerUrl) {
  console.error(
    "找不到运行中的 Shared Sessions broker。请先在 Paseo 中启用插件，并在插件设置页点击一次“启动”或等待状态显示“运行中”。",
  );
  process.exit(1);
}
if (!(await probeBroker(brokerUrl))) {
  console.error("Shared Sessions broker 状态文件已过期或端口不可达，请在 Paseo 插件设置页重新启用或点击启动。");
  process.exit(1);
}

const openArgs = [
  "-n",
  "-a",
  appPath,
  "--env",
  `CODEX_APP_SERVER_WS_URL=${brokerUrl}`,
];
if (args.has("--dry-run")) {
  console.log(`[dry-run] open ${openArgs.map((value) => JSON.stringify(value)).join(" ")}`);
  process.exit(0);
}
const openEnv = { ...process.env };
delete openEnv.CODEX_APP_SERVER_FORCE_CLI;
delete openEnv.CODEX_APP_SERVER_USE_LOCAL_DAEMON;
const opened = spawnSync("open", openArgs, { stdio: "inherit", env: openEnv });
process.exit(opened.status ?? 1);
