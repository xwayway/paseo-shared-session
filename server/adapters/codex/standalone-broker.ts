import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SharedSessionBroker } from "../../broker/broker";
import {
  removeBrokerState,
  writeBrokerState,
} from "../../broker-state";
import { CodexDaemonManager } from "./daemon";
import { resolveCodexExecutable } from "./environment";

interface StableEndpoint {
  port: number;
  token: string;
}

function appSupportDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Paseo Shared Sessions");
  }
  return path.join(os.homedir(), ".paseo-shared-session");
}

function endpointPath(): string {
  return path.join(appSupportDir(), "broker-endpoint.json");
}

async function loadEndpoint(): Promise<StableEndpoint | null> {
  try {
    const parsed = JSON.parse(await readFile(endpointPath(), "utf8")) as Partial<StableEndpoint>;
    if (
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      parsed.port <= 65_535 &&
      typeof parsed.token === "string" &&
      parsed.token.length >= 16
    ) {
      return { port: parsed.port, token: parsed.token };
    }
  } catch {
    // Create a new stable endpoint below.
  }
  return null;
}

async function saveEndpoint(endpoint: StableEndpoint): Promise<void> {
  await mkdir(appSupportDir(), { recursive: true, mode: 0o700 });
  const target = endpointPath();
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, JSON.stringify(endpoint), {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporary, target);
}

function setLaunchdEnvironment(url: string): void {
  if (process.platform !== "darwin") return;
  const result = spawnSync("/bin/launchctl", ["setenv", "CODEX_APP_SERVER_WS_URL", url], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    process.stderr.write(
      `[paseo-shared-session] Could not set CODEX_APP_SERVER_WS_URL: ${result.stderr.trim()}\n`,
    );
  }
}

const savedEndpoint = await loadEndpoint();
const token = savedEndpoint?.token ?? randomBytes(24).toString("base64url");
const requestedPort = savedEndpoint?.port ?? 0;
const broker = new SharedSessionBroker({ token, port: requestedPort });
const daemon = new CodexDaemonManager(() => undefined);
const codexCommand = await resolveCodexExecutable("");
daemon.setCommand(codexCommand);
const daemonStatus = await daemon.ensureRunning().catch((error: unknown) => {
  process.stderr.write(
    `[paseo-shared-session] Could not prepare Codex daemon: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
  return daemon.snapshot();
});
const socketPath =
  daemonStatus.socketPath ||
  path.join(os.homedir(), ".codex", "app-server-control", "app-server-control.sock");

let url: string;
try {
  url = await broker.ensureStarted(socketPath);
} catch (error) {
  process.stderr.write(
    `[paseo-shared-session] Stable broker could not listen on ${requestedPort}: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
  process.exit(1);
}

const actualPort = Number(new URL(url).port);
if (!savedEndpoint || savedEndpoint.port !== actualPort || savedEndpoint.token !== token) {
  await saveEndpoint({ port: actualPort, token });
}
await writeBrokerState(url, "standalone");
setLaunchdEnvironment(url);
process.stdout.write(
  `${JSON.stringify({
    level: "info",
    message: "Stable Shared Sessions broker ready",
    url,
    upstreamSocket: socketPath,
  })}\n`,
);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  broker.stop();
  void removeBrokerState(url).finally(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
