#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import WebSocket from "ws";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const codexPath =
  process.env.CODEX_CLI_PATH ||
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-cli-adapter-"));
const codexHome = path.join(tempRoot, "codex-home");
mkdirSync(codexHome, { recursive: true });
const realAuthPath = path.join(os.homedir(), ".codex", "auth.json");
const hasCodexAuth = existsSync(realAuthPath);
if (hasCodexAuth) {
  symlinkSync(realAuthPath, path.join(codexHome, "auth.json"));
}
const brokerHarnessPath = path.join(tempRoot, "broker-harness.ts");
const brokerHarnessOutPath = path.join(tempRoot, "broker-harness.mjs");
const launcherPath = path.join(tempRoot, "codex-cli-launcher.mjs");
const expectScriptPath = path.join(tempRoot, "run-cli.expect");
const processes = [];
let rpcClient = null;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function removePaseoAgentEnv(env) {
  const result = { ...env };
  delete result.PASEO_AGENT_ID;
  return result;
}

function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const value = predicate();
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(poll, 100);
    };
    poll();
  });
}

function connectBearer(originUrl, token, authorization = `Bearer ${token}`) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(originUrl, {
      headers: { Authorization: authorization },
    });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      reject(new Error(`WebSocket rejected with HTTP ${response.statusCode}`));
    });
  });
}

async function createRpcClient(originUrl, token) {
  const socket = await connectBearer(originUrl, token);
  let nextId = 1;
  const pending = new Map();
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString("utf8"));
    if (typeof message.id !== "number") return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  });
  return {
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}`));
        }, 10_000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
    close() {
      socket.close();
    },
  };
}

try {
  await build({
    entryPoints: [
      path.join(rootDir, "server", "adapters", "codex", "cli-launcher.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: launcherPath,
  });

  const help = spawnSync(process.execPath, [launcherPath, "--shared-help"], {
    encoding: "utf8",
  });
  assert(help.status === 0 && help.stdout.includes("does not replace"), "launcher help failed");

  const nonLoopback = spawnSync(process.execPath, [launcherPath], {
    encoding: "utf8",
    env: {
      ...removePaseoAgentEnv(process.env),
      PASEO_SHARED_SESSION_BROKER_URL: `ws://example.com:49660/${"a".repeat(24)}`,
    },
  });
  assert(
    nonLoopback.status !== 0 && nonLoopback.stderr.includes("non-loopback"),
    "launcher must refuse non-loopback broker endpoints",
  );

  const start = spawnSync(codexPath, ["app-server", "daemon", "start"], {
    env: { ...process.env, CODEX_HOME: codexHome },
    encoding: "utf8",
  });
  assert(start.status === 0, `daemon start failed: ${start.stderr}`);
  const version = spawnSync(codexPath, ["app-server", "daemon", "version"], {
    env: { ...process.env, CODEX_HOME: codexHome },
    encoding: "utf8",
  });
  assert(version.status === 0, `daemon version failed: ${version.stderr}`);
  const daemon = JSON.parse(version.stdout);

  writeFileSync(
    brokerHarnessPath,
    [
      `import { SharedSessionBroker } from ${JSON.stringify(
        path.join(rootDir, "server", "broker", "broker.ts"),
      )};`,
      "const broker = new SharedSessionBroker();",
      "const url = await broker.ensureStarted(process.env.SOCKET_PATH);",
      'process.stdout.write(`${JSON.stringify({ kind: "ready", url })}\\n`);',
      "setInterval(() => {",
      '  process.stdout.write(`${JSON.stringify({ kind: "snapshot", coordination: broker.coordinationSnapshot() })}\\n`);',
      "}, 100);",
      'process.on("SIGTERM", () => { broker.stop(); process.exit(0); });',
    ].join("\n"),
  );
  await build({
    entryPoints: [brokerHarnessPath],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: brokerHarnessOutPath,
  });
  const brokerProcess = spawn(process.execPath, [brokerHarnessOutPath], {
    env: { ...process.env, CODEX_HOME: codexHome, SOCKET_PATH: daemon.socketPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(brokerProcess);
  let brokerOutput = "";
  let brokerError = "";
  let brokerUrl = null;
  let latestCoordination = null;
  const brokersReady = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`broker harness did not start: ${brokerError}`)),
      10_000,
    );
    brokerProcess.stderr.on("data", (chunk) => {
      brokerError += chunk.toString("utf8");
    });
    brokerProcess.stdout.on("data", (chunk) => {
      brokerOutput += chunk.toString("utf8");
      let newline = brokerOutput.indexOf("\n");
      while (newline !== -1) {
        const line = brokerOutput.slice(0, newline).trim();
        brokerOutput = brokerOutput.slice(newline + 1);
        newline = brokerOutput.indexOf("\n");
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.kind === "ready") {
          brokerUrl = message.url;
          clearTimeout(timer);
          resolve(message.url);
        } else if (message.kind === "snapshot") {
          latestCoordination = message.coordination;
        }
      }
    });
  });
  brokerUrl = await brokersReady;
  await waitFor(
    () => latestCoordination?.providers?.length > 0,
    3_000,
    "provider capability manifest",
  );
  const providerManifest = latestCoordination.providers.find(
    (provider) => provider.providerId === "codex",
  );
  assert(
    providerManifest?.protocolVersion === 1 &&
      providerManifest.sharingMode === "live-shared" &&
      providerManifest.capabilities.includes("session.live.attach"),
    "broker must publish the Codex live-shared capability manifest",
  );
  const parsedBrokerUrl = new URL(brokerUrl);
  const token = decodeURIComponent(parsedBrokerUrl.pathname.replace(/^\/+/, ""));
  const originUrl = `ws://${parsedBrokerUrl.host}`;

  let invalidRejected = false;
  try {
    const invalid = await connectBearer(
      originUrl,
      token,
      "Bearer invalid-token",
    );
    invalid.close();
  } catch {
    invalidRejected = true;
  }
  assert(invalidRejected, "broker must reject an invalid bearer token");

  const bearerClient = await connectBearer(originUrl, token);
  bearerClient.close();
  await waitFor(
    () => latestCoordination?.clients?.length === 0,
    3_000,
    "bearer client cleanup",
  );

  rpcClient = await createRpcClient(originUrl, token);
  await rpcClient.call("initialize", {
    clientInfo: { name: "codex_desktop", title: "Codex Desktop", version: "test" },
    capabilities: { experimentalApi: true },
  });
  const started = await rpcClient.call("thread/start", {
    cwd: tempRoot,
    ephemeral: false,
    modelProvider: "openai",
  });
  const threadId = started.thread.id;
  assert(typeof threadId === "string" && threadId.length > 0, "test thread was not created");
  await rpcClient.call("thread/shellCommand", {
    threadId,
    command: 'printf "%s" "cli-shared-thread-seed"',
    timeoutMs: 5_000,
  });
  const runtimeDiagnostics = await rpcClient.call(
    "shared-session/diagnostics",
    {},
  );
  assert(
    runtimeDiagnostics.runtimes.find((runtime) => runtime.providerId === "codex")
      ?.state === "connected" &&
      runtimeDiagnostics.runtimes.find((runtime) => runtime.providerId === "codex")
        ?.endpoint === daemon.socketPath,
    "Codex runtime diagnostics should report the initialized daemon socket",
  );
  assert(
    runtimeDiagnostics.clients.length === 0 &&
      runtimeDiagnostics.sessions.length === 1 &&
      runtimeDiagnostics.leases.length === 1,
    "diagnostics should expose sessions and leases without counting its caller",
  );

  let cliOutput = "";
  let cliPresence = null;
  let cliLease = null;
  if (process.platform === "darwin") {
    writeFileSync(
      expectScriptPath,
      [
        "set timeout 0",
        "spawn -noecho $env(PASEO_TEST_NODE) $env(PASEO_TEST_LAUNCHER) resume $env(PASEO_TEST_THREAD_ID)",
        "interact",
      ].join("\n"),
    );
    const launcherEnv = {
      ...removePaseoAgentEnv(process.env),
      CODEX_HOME: codexHome,
      TERM: "xterm-256color",
      PASEO_SHARED_SESSION_BROKER_URL: brokerUrl,
      PASEO_SHARED_CODEX_COMMAND: codexPath,
      PASEO_TEST_NODE: process.execPath,
      PASEO_TEST_LAUNCHER: launcherPath,
      PASEO_TEST_THREAD_ID: threadId,
    };
    const cliProcess = spawn(
      "/usr/bin/expect",
      ["-f", expectScriptPath],
      {
        cwd: tempRoot,
        env: launcherEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      },
    );
    processes.push(cliProcess);
    cliProcess.stdout.on("data", (chunk) => {
      cliOutput += chunk.toString("utf8");
    });
    cliProcess.stderr.on("data", (chunk) => {
      cliOutput += chunk.toString("utf8");
    });
    try {
      const joined = await waitFor(
        () => {
          const client = latestCoordination?.clients?.find(
            (entry) =>
              entry.initialized && entry.adapterId === "codex-cli",
          );
          if (!hasCodexAuth) return client ? { client, lease: null } : null;
          const lease = latestCoordination?.leases?.find(
            (entry) =>
              entry.key.includes(threadId) && entry.subscriberIds.length >= 2,
          );
          return client && lease ? { client, lease } : null;
        },
        12_000,
        "Codex CLI to join the shared thread through the launcher",
      );
      cliPresence = joined.client;
      cliLease = joined.lease;
    } catch (error) {
      const plainOutput = cliOutput.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
      process.stderr.write(
        `CLI output before timeout:\n${plainOutput.slice(-4000)}\n` +
          `Latest coordination snapshot:\n${JSON.stringify(latestCoordination, null, 2)}\n` +
          `Broker stderr:\n${brokerError.slice(-4000)}\n`,
      );
      throw error;
    }
    cliProcess.stdin.write("\u0003");
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!cliProcess.killed) {
      try {
        process.kill(-cliProcess.pid, "SIGTERM");
      } catch {
        cliProcess.kill("SIGTERM");
      }
    }
  } else {
    process.stdout.write("Skipping PTY Codex CLI launch on non-macOS platform.\n");
  }
  rpcClient.close();
  rpcClient = null;

  console.log(
    JSON.stringify(
      {
        ok: true,
        bearerAuthentication: true,
        invalidBearerRejected: true,
        nonLoopbackRejected: true,
        providerCapabilityProtocol: providerManifest.protocolVersion,
        providerSharingMode: providerManifest.sharingMode,
        runtimeDiagnostics: true,
        codexCliConnected: Boolean(cliPresence),
        sameThreadJoined: hasCodexAuth ? Boolean(cliLease) : null,
        threadId: cliLease ? threadId : null,
        subscriberCount: cliLease?.subscriberIds.length ?? 0,
        client: cliPresence
          ? {
              adapterId: cliPresence.adapterId ?? null,
              name: cliPresence.name ?? null,
              title: cliPresence.title ?? null,
            }
          : null,
      },
      null,
      2,
    ),
  );
  if (cliOutput && !cliPresence) process.stderr.write(cliOutput);
} finally {
  rpcClient?.close();
  for (const child of processes.reverse()) {
    if (child.exitCode !== null) continue;
    try {
      if (child.spawnargs?.[0] === "/usr/bin/expect") {
        process.kill(-child.pid, "SIGTERM");
      } else {
        child.kill("SIGTERM");
      }
    } catch {
      // Process already exited.
    }
  }
  spawnSync(codexPath, ["app-server", "daemon", "stop"], {
    env: { ...process.env, CODEX_HOME: codexHome },
    encoding: "utf8",
  });
  rmSync(tempRoot, { recursive: true, force: true });
}
