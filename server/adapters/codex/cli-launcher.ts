import { spawn } from "node:child_process";
import { readBrokerState } from "../../broker-state";
import { UnixWebSocketClient } from "../../transport/unix-websocket";
import { resolveCodexExecutable } from "./environment";

const TOKEN_ENV_NAME = "PASEO_SHARED_SESSION_TOKEN";
const BROKER_URL_ENV = "PASEO_SHARED_SESSION_BROKER_URL";

interface BrokerConnection {
  sourceUrl: string;
  originUrl: string;
  token: string;
}

function usage(): string {
  return [
    "Usage: paseo-shared-codex [Codex CLI arguments...]",
    "",
    "Launch the official Codex terminal client through the Shared Sessions broker.",
    "Arguments are forwarded to Codex after the broker remote options.",
    "",
    "Examples:",
    "  paseo-shared-codex",
    "  paseo-shared-codex resume --last",
    "  paseo-shared-codex resume <thread-id>",
    "",
    "This command does not replace or modify the global `codex` executable.",
    "Start Paseo or the Shared Sessions macOS broker first.",
  ].join("\n");
}

function parseBrokerConnection(rawUrl: string): BrokerConnection {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Shared Sessions broker URL is invalid");
  }
  if (url.protocol !== "ws:") {
    throw new Error(`Unsupported Shared Sessions broker protocol: ${url.protocol}`);
  }
  if (url.hostname !== "127.0.0.1") {
    throw new Error(
      `Refusing non-loopback Shared Sessions broker endpoint: ${url.hostname}`,
    );
  }
  const encodedToken = url.pathname.replace(/^\/+/, "");
  let token: string;
  try {
    token = decodeURIComponent(encodedToken);
  } catch {
    throw new Error("Shared Sessions broker token is malformed");
  }
  if (token.length < 16) {
    throw new Error("Shared Sessions broker token is missing or invalid");
  }
  return {
    sourceUrl: rawUrl,
    originUrl: `ws://${url.host}`,
    token,
  };
}

async function resolveBrokerConnection(): Promise<BrokerConnection> {
  const explicitUrl = process.env[BROKER_URL_ENV]?.trim();
  if (explicitUrl) return parseBrokerConnection(explicitUrl);
  const state = await readBrokerState();
  if (!state?.url) {
    throw new Error(
      "Shared Sessions broker is not running. Open Paseo, or install the macOS desktop integration first.",
    );
  }
  return parseBrokerConnection(state.url);
}

async function probeBroker(connection: BrokerConnection): Promise<void> {
  try {
    const socket = await UnixWebSocketClient.connectUrl(connection.originUrl, {
      connectTimeoutMs: 2_000,
      headers: {
        Authorization: `Bearer ${connection.token}`,
      },
    });
    socket.close(1000, "launcher health probe");
  } catch {
    throw new Error(
      `Shared Sessions broker at ${connection.originUrl} is unreachable or still running an older version. Open Paseo or restart the desktop LaunchAgent.`,
    );
  }
}

function hasRemoteOption(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--remote" ||
      arg.startsWith("--remote=") ||
      arg === "--remote-auth-token-env" ||
      arg.startsWith("--remote-auth-token-env="),
  );
}

async function run(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === "--shared-help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (hasRemoteOption(args)) {
    process.stderr.write(
      "[paseo-shared-codex] --remote and --remote-auth-token-env are managed by this launcher.\n",
    );
    return 2;
  }

  const connection = await resolveBrokerConnection();
  await probeBroker(connection);
  const codexCommand = await resolveCodexExecutable(
    process.env.PASEO_SHARED_CODEX_COMMAND?.trim() ?? "",
  );
  if (!codexCommand) {
    throw new Error(
      "Codex CLI was not found. Install Codex Desktop or set PASEO_SHARED_CODEX_COMMAND.",
    );
  }

  const child = spawn(
    codexCommand,
    [
      "--remote",
      connection.originUrl,
      "--remote-auth-token-env",
      TOKEN_ENV_NAME,
      ...args,
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        [TOKEN_ENV_NAME]: connection.token,
      },
      stdio: "inherit",
      shell: false,
      windowsHide: true,
    },
  );

  const forward = (signal: NodeJS.Signals) => {
    if (!child.killed) child.kill(signal);
  };
  const onSigterm = () => forward("SIGTERM");
  const onSigint = () => forward("SIGINT");
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);

  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (signal) {
          const signalCode =
            signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
          resolve(signalCode);
          return;
        }
        resolve(code ?? 1);
      });
    });
  } finally {
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
  }
}

void run()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[paseo-shared-codex] ${message}\n`);
    process.exitCode = 1;
  });
