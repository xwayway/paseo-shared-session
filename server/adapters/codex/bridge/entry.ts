import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { UnixWebSocketClient } from "../../../transport/unix-websocket";

interface CliOptions {
  socketPath: string | null;
  brokerUrl: string | null;
  targetCommand: string;
  targetArgs: string[];
}

interface BridgePlan {
  kind: "bridge";
  config: Record<string, unknown>;
}

interface FallbackPlan {
  kind: "fallback";
  reason: string;
}

class JsonLineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (!text) return [];
    this.buffer += text;
    return this.drain();
  }

  flush(): string[] {
    const tail = this.decoder.end();
    if (tail) this.buffer += tail;
    const lines = this.drain();
    if (this.buffer) {
      lines.push(this.buffer);
      this.buffer = "";
    }
    return lines;
  }

  private drain(): string[] {
    const lines: string[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
    }
    return lines;
  }
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  const separator = argv.indexOf("--");
  if (separator === -1) throw new Error("Missing '--' before the Codex command");
  let socketPath: string | null = null;
  let brokerUrl: string | null = null;
  for (let index = 0; index < separator; index += 1) {
    if (argv[index] === "--socket" && argv[index + 1]) {
      socketPath = argv[++index]!;
    } else if (argv[index] === "--broker-url" && argv[index + 1]) {
      brokerUrl = argv[++index]!;
    }
  }
  const targetCommand = argv[separator + 1];
  if (!targetCommand) throw new Error("Missing Codex executable after '--'");
  return {
    socketPath,
    brokerUrl,
    targetCommand,
    targetArgs: argv.slice(separator + 2),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTomlString(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function setAgentEnvironment(config: Record<string, unknown>, key: string, value: string): void {
  const shell = isRecord(config.shell_environment_policy)
    ? config.shell_environment_policy
    : (config.shell_environment_policy = {});
  const set = isRecord(shell.set) ? shell.set : (shell.set = {});
  set[key] = value;
}

function agentEnvironmentValue(
  config: Record<string, unknown>,
  key: string,
): string | null {
  const shell = isRecord(config.shell_environment_policy)
    ? config.shell_environment_policy
    : null;
  const set = shell && isRecord(shell.set) ? shell.set : null;
  return set && typeof set[key] === "string" ? set[key] : null;
}

function appendConfigFlag(
  config: Record<string, unknown>,
  assignment: string,
): FallbackPlan | null {
  const equals = assignment.indexOf("=");
  if (equals <= 0) return { kind: "fallback", reason: "Unsupported malformed -c value" };
  const key = assignment.slice(0, equals).trim();
  const value = parseTomlString(assignment.slice(equals + 1));
  if (key === "shell_environment_policy.set.PASEO_AGENT_ID") {
    setAgentEnvironment(config, "PASEO_AGENT_ID", value);
    return null;
  }
  return {
    kind: "fallback",
    reason: `Unsupported process-scoped Codex config: ${key}`,
  };
}

function planLaunch(args: readonly string[]): BridgePlan | FallbackPlan {
  const appServerIndex = args.indexOf("app-server");
  if (appServerIndex === -1) {
    return { kind: "fallback", reason: "Command is not codex app-server" };
  }
  const next = args[appServerIndex + 1];
  if (next && !next.startsWith("-") && ["daemon", "proxy", "generate-ts", "generate-json-schema", "help"].includes(next)) {
    return { kind: "fallback", reason: `Not a stdio app-server command: ${next}` };
  }
  const leading = args.slice(0, appServerIndex);
  if (leading.some((arg) => arg.startsWith("-")) || leading.length > 1) {
    return { kind: "fallback", reason: "Unsupported flags before codex app-server" };
  }

  const config: Record<string, unknown> = {};
  for (let index = appServerIndex + 1; index < args.length; index += 1) {
    const flag = args[index]!;
    if (flag === "--stdio") continue;
    if (flag === "--listen" && args[index + 1] === "stdio://") {
      index += 1;
      continue;
    }
    if (flag === "--listen=stdio://") continue;
    if (flag === "--enable" && args[index + 1] === "goals") {
      index += 1;
      continue;
    }
    if (flag === "--enable=goals") continue;
    if (flag === "-c" || flag === "--config") {
      const assignment = args[index + 1];
      if (!assignment) return { kind: "fallback", reason: `Missing value for ${flag}` };
      const rejected = appendConfigFlag(config, assignment);
      if (rejected) return rejected;
      index += 1;
      continue;
    }
    if (flag.startsWith("-c=") || flag.startsWith("--config=")) {
      const assignment = flag.slice(flag.indexOf("=") + 1);
      const rejected = appendConfigFlag(config, assignment);
      if (rejected) return rejected;
      continue;
    }
    return { kind: "fallback", reason: `Unsupported per-process Codex flag: ${flag}` };
  }

  const environmentAgentId = process.env.PASEO_AGENT_ID?.trim();
  if (
    environmentAgentId &&
    agentEnvironmentValue(config, "PASEO_AGENT_ID") === null
  ) {
    setAgentEnvironment(config, "PASEO_AGENT_ID", environmentAgentId);
  }
  return { kind: "bridge", config };
}

function mergeConfig(
  base: Record<string, unknown>,
  override: unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  if (!isRecord(override)) return result;
  for (const [key, value] of Object.entries(override)) {
    const previous = result[key];
    if (isRecord(previous) && isRecord(value)) {
      result[key] = mergeConfig(previous, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function rewriteClientMessage(
  line: string,
  config: Record<string, unknown>,
): string {
  if (!line.startsWith("{")) return line;
  try {
    const message = JSON.parse(line) as {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (
      (message.method === "thread/start" ||
        message.method === "thread/resume" ||
        message.method === "thread/fork") &&
      isRecord(message.params)
    ) {
      message.params = {
        ...message.params,
        config: mergeConfig(config, message.params.config),
      };
      return JSON.stringify(message);
    }
    return line;
  } catch {
    return line;
  }
}

function spawnFallback(
  command: string,
  args: readonly string[],
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
      shell: false,
      windowsHide: true,
    });
    let exited = false;
    const forward = (signal: NodeJS.Signals) => {
      if (!exited) {
        try {
          child.kill(signal);
        } catch {
          // Ignore a child that has already exited.
        }
      }
    };
    const onSigTerm = () => forward("SIGTERM");
    const onSigInt = () => forward("SIGINT");
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
    child.on("error", (error) => {
      exited = true;
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      reject(error);
    });
    child.on("close", (code, signal) => {
      exited = true;
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      resolve({ code, signal });
    });
  });
}

async function runBridge(
  connection: { socketPath: string | null; brokerUrl: string | null },
  config: Record<string, unknown>,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const socket = connection.brokerUrl
    ? await UnixWebSocketClient.connectUrl(connection.brokerUrl, { connectTimeoutMs: 5_000 })
    : await UnixWebSocketClient.connect({
        socketPath: connection.socketPath ?? "",
        connectTimeoutMs: 5_000,
      });
  const inputSplitter = new JsonLineSplitter();
  let finished = false;
  let intentionalClose = false;

  return new Promise((resolve) => {
    const finish = (code: number, signal: NodeJS.Signals | null = null) => {
      if (finished) return;
      finished = true;
      process.off("SIGTERM", onShutdown);
      process.off("SIGINT", onShutdown);
      resolve({ code, signal });
    };
    const closeSocket = () => {
      intentionalClose = true;
      socket.close(1000, "paseo agent closed");
    };
    const onShutdown = () => {
      closeSocket();
      finish(0);
    };
    process.on("SIGTERM", onShutdown);
    process.on("SIGINT", onShutdown);

    socket.on("message", (text: string) => {
      if (finished || process.stdout.destroyed || !process.stdout.writable) return;
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    });
    socket.on("error", (error: Error) => {
      if (!finished) {
        process.stderr.write(`[paseo-shared-session] ${error.message}\n`);
        finish(1);
      }
    });
    socket.on("close", () => {
      if (!finished && !intentionalClose) {
        process.stderr.write("[paseo-shared-session] Shared Codex daemon connection closed.\n");
        finish(1);
      }
    });
    process.stdout.on("error", () => {
      closeSocket();
      finish(0);
    });
    process.stdin.on("data", (chunk: Buffer) => {
      for (const line of inputSplitter.push(chunk)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        socket.sendText(rewriteClientMessage(trimmed, config));
      }
    });
    process.stdin.on("end", () => {
      for (const line of inputSplitter.flush()) {
        const trimmed = line.trim();
        if (trimmed) {
          socket.sendText(rewriteClientMessage(trimmed, config));
        }
      }
      closeSocket();
      finish(0);
    });
  });
}

function exitWithResult(result: { code: number | null; signal: NodeJS.Signals | null }): never {
  if (result.code !== null) process.exit(result.code);
  if (result.signal) {
    try {
      process.kill(process.pid, result.signal);
    } catch {
      process.exit(1);
    }
  }
  process.exit(0);
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  const plan = planLaunch(options.targetArgs);
  if (plan.kind === "fallback" || (!options.socketPath && !options.brokerUrl)) {
    exitWithResult(await spawnFallback(options.targetCommand, options.targetArgs));
  }
  try {
    exitWithResult(
      await runBridge(
        { socketPath: options.socketPath, brokerUrl: options.brokerUrl },
        plan.config,
      ),
    );
  } catch (error) {
    if (process.env.PASEO_SHARED_SESSION_DEBUG === "1") {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[paseo-shared-session] Shared daemon unavailable (${message}); using a dedicated app-server.\n`);
    }
    exitWithResult(await spawnFallback(options.targetCommand, options.targetArgs));
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[paseo-shared-session] Bridge failed: ${message}\n`);
  process.exit(1);
});
