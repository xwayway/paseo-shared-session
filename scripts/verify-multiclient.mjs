#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import WebSocket from "ws";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const codexPath =
  process.env.CODEX_CLI_PATH ||
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-shared-session-verify-"));
const codexHome = path.join(tempRoot, "codex-home");
mkdirSync(codexHome, { recursive: true });
const bridgePath = path.join(tempRoot, "bridge.mjs");
const env = { ...process.env, CODEX_HOME: codexHome };
const processes = [];
const webSockets = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

class BridgeClient {
  constructor(brokerUrl) {
    this.nextId = 1;
    this.buffer = "";
    this.pending = new Map();
    this.notifications = [];
    this.waiters = [];
    const targetArgs = [
      "-c",
      'shell_environment_policy.set.PASEO_AGENT_ID="agent-from-paseo"',
      "--enable",
      "goals",
    ];
    this.child = spawn(
      process.execPath,
      [
        bridgePath,
        "--broker-url",
        brokerUrl,
        "--",
        codexPath,
        "app-server",
        ...targetArgs,
      ],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    processes.push(this.child);
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let newline = this.buffer.indexOf("\n");
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.handleMessage(JSON.parse(line));
        newline = this.buffer.indexOf("\n");
      }
    });
  }

  call(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  waitForNotification(method, predicate = () => true) {
    const existing = this.notifications.find(
      (message) => message.method === method && predicate(message.params),
    );
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for notification ${method}`));
      }, 10_000);
      this.waiters.push({ method, predicate, resolve, reject, timer });
    });
  }

  close() {
    this.child.stdin.end();
  }

  handleMessage(message) {
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(
            new Error(`${pending.method}: ${JSON.stringify(message.error)}`),
          );
        }
        else pending.resolve(message.result);
      }
      return;
    }
    this.notifications.push(message);
    this.waiters = this.waiters.filter((waiter) => {
      if (waiter.method !== message.method || !waiter.predicate(message.params)) return true;
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return false;
    });
  }
}

class DesktopLikeClient {
  constructor(socket) {
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.waiters = [];
    this.socket = socket;
    socket.on("message", (raw) => this.handleMessage(JSON.parse(raw.toString())));
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      webSockets.push(socket);
      socket.once("open", () => resolve(new DesktopLikeClient(socket)));
      socket.once("error", reject);
    });
  }

  call(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  waitForNotification(method, predicate = () => true) {
    const existing = this.notifications.find(
      (message) => message.method === method && predicate(message.params),
    );
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for notification ${method}`));
      }, 10_000);
      this.waiters.push({ method, predicate, resolve, reject, timer });
    });
  }

  handleMessage(message) {
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(new Error(`${pending.method}: ${JSON.stringify(message.error)}`));
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }
    this.notifications.push(message);
    this.waiters = this.waiters.filter((waiter) => {
      if (waiter.method !== message.method || !waiter.predicate(message.params)) return true;
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return false;
    });
  }

  close() {
    this.socket.close();
  }
}

try {
  await build({
    entryPoints: [
      path.join(rootDir, "server", "adapters", "codex", "bridge", "entry.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: bridgePath,
  });

  const start = spawnSync(
    codexPath,
    ["app-server", "daemon", "start", "--enable", "goals"],
    { env, encoding: "utf8" },
  );
  assert(start.status === 0, `daemon start failed: ${start.stderr}`);
  const version = spawnSync(codexPath, ["app-server", "daemon", "version"], {
    env,
    encoding: "utf8",
  });
  assert(version.status === 0, `daemon version failed: ${version.stderr}`);
  const daemon = JSON.parse(version.stdout);
  assert(daemon.status === "running", "isolated shared daemon is not running");

  const brokerHarnessPath = path.join(tempRoot, "broker-harness.ts");
  writeFileSync(
    brokerHarnessPath,
    [
      `import { SharedSessionBroker } from ${JSON.stringify(path.join(rootDir, "server", "broker", "broker.ts"))};`,
      "const broker = new SharedSessionBroker();",
      "const url = await broker.ensureStarted(process.env.SOCKET_PATH);",
      'process.stdout.write(`${JSON.stringify({ url })}\\n`);',
      'process.on("SIGTERM", () => { broker.stop(); process.exit(0); });',
    ].join("\n"),
  );
  const brokerHarnessOutPath = path.join(tempRoot, "broker-harness.mjs");
  await build({
    entryPoints: [brokerHarnessPath],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: brokerHarnessOutPath,
  });
  const brokerProcess = spawn(process.execPath, [brokerHarnessOutPath], {
    env: { ...env, SOCKET_PATH: daemon.socketPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(brokerProcess);
  let brokerStderr = "";
  brokerProcess.stderr.on("data", (chunk) => {
    brokerStderr += chunk;
  });
  const brokerUrl = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      reject(new Error(`broker harness did not start: ${brokerStderr}`));
    }, 10_000);
    brokerProcess.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      const newline = output.indexOf("\n");
      if (newline === -1) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(output.slice(0, newline)).url);
      } catch (error) {
        reject(error);
      }
    });
  });

  const first = new BridgeClient(brokerUrl);
  const second = new BridgeClient(brokerUrl);
  await Promise.all([
    first.call("initialize", {
      clientInfo: { name: "bridge-a", version: "1" },
      capabilities: { experimentalApi: true },
    }),
    second.call("initialize", {
      clientInfo: { name: "bridge-b", version: "1" },
      capabilities: { experimentalApi: true },
    }),
  ]);

  const started = await first.call("thread/start", {
    cwd: tempRoot,
    ephemeral: false,
    modelProvider: "openai",
  });
  const threadId = started.thread.id;
  assert(typeof threadId === "string" && threadId.length > 0, "thread/start returned no thread");
  const seedComplete = first.waitForNotification(
    "item/completed",
    (params) =>
      params.item?.type === "commandExecution" &&
      String(params.item?.command ?? "").includes("seed-rollout"),
  );
  await first.call("thread/shellCommand", {
    threadId,
    command: 'printf "%s" "seed-rollout"',
    timeoutMs: 5_000,
  });
  await seedComplete;

  const loaded = await second.call("thread/loaded/list", {});
  assert(
    Array.isArray(loaded.data) && loaded.data.length === 0,
    "bridge must hide preloaded threads so Paseo rejoins via thread/resume",
  );
  const resumed = await second.call("thread/resume", {
    threadId,
    excludeTurns: true,
  });
  assert(resumed.thread.id === threadId, "second client resumed a different thread");

  await first.call("thread/name/set", { threadId, name: "Shared title" });
  await second.waitForNotification(
    "thread/name/updated",
    (params) => params.threadId === threadId && params.threadName === "Shared title",
  );

  const fromFirst = second.waitForNotification(
    "item/commandExecution/outputDelta",
    (params) => params.delta === "agent-from-paseo",
  );
  await first.call("thread/shellCommand", {
    threadId,
    command: 'printf "%s" "$PASEO_AGENT_ID"',
    timeoutMs: 5_000,
  });
  await fromFirst;

  const fromSecond = first.waitForNotification(
    "item/commandExecution/outputDelta",
    (params) => params.delta === "agent-from-paseo",
  );
  await second.call("thread/shellCommand", {
    threadId,
    command: 'printf "%s" "$PASEO_AGENT_ID"',
    timeoutMs: 5_000,
  });
  await fromSecond;

  const desktop = await DesktopLikeClient.connect(brokerUrl);
  await desktop.call("initialize", {
    clientInfo: { name: "codex_desktop", title: "Codex Desktop", version: "test" },
    capabilities: {
      experimentalApi: true,
      requiredHumanApproval: true,
      requestAttestation: true,
    },
  });
  const desktopResume = await desktop.call("thread/resume", {
    threadId,
    excludeTurns: true,
  });
  assert(desktopResume.thread.id === threadId, "standard WebSocket client could not join the thread");
  const desktopOutput = desktop.waitForNotification(
    "item/commandExecution/outputDelta",
    (params) => params.delta === "agent-from-paseo",
  );
  await first.call("thread/shellCommand", {
    threadId,
    command: 'printf "%s" "$PASEO_AGENT_ID"',
    timeoutMs: 5_000,
  });
  await desktopOutput;
  const desktopWriteSeenByPaseo = second.waitForNotification(
    "item/commandExecution/outputDelta",
    (params) => params.delta === "desktop-input",
  );
  await desktop.call("thread/shellCommand", {
    threadId,
    command: 'printf "%s" "desktop-input"',
    timeoutMs: 5_000,
  });
  await desktopWriteSeenByPaseo;
  await desktop.call("thread/unsubscribe", { threadId });
  desktop.close();

  await first.call("thread/unsubscribe", { threadId });
  await second.call("thread/unsubscribe", { threadId });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const reacquired = await second.call("thread/resume", {
    threadId,
    excludeTurns: true,
  });
  assert(reacquired.thread.id === threadId, "last unsubscribe did not release the upstream writer");

  first.close();
  second.close();
  await new Promise((resolve) => setTimeout(resolve, 250));

  const afterClose = spawnSync(codexPath, ["app-server", "daemon", "version"], {
    env,
    encoding: "utf8",
  });
  assert(
    afterClose.status === 0 && JSON.parse(afterClose.stdout).status === "running",
    "closing a bridge must not stop the shared daemon",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        threadId,
        resumedBySecondClient: true,
        standardWebSocketDesktopClientJoined: true,
        desktopAndPaseoWritesCrossBroadcast: true,
        titleBroadcast: true,
        shellOutputBroadcastBothDirections: true,
        pasetoAgentEnvironmentPreserved: true,
        writerReleasedAndReacquired: true,
        daemonSurvivedBridgeClose: true,
      },
      null,
      2,
    ),
  );
} finally {
  for (const socket of webSockets) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  }
  for (const child of processes) {
    if (!child.killed) child.kill("SIGTERM");
  }
  spawnSync(codexPath, ["app-server", "daemon", "stop"], { env, encoding: "utf8" });
  rmSync(tempRoot, { recursive: true, force: true });
}
