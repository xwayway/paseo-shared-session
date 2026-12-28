#!/usr/bin/env node

// server/adapters/codex/cli-launcher.ts
import { spawn } from "node:child_process";

// server/broker-state.ts
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
function brokerStatePath() {
  const user = typeof process.getuid === "function" ? String(process.getuid()) : os.userInfo().username;
  return path.join(os.tmpdir(), `paseo-shared-session-broker-${user}.json`);
}
async function readBrokerState() {
  try {
    const parsed = JSON.parse(await readFile(brokerStatePath(), "utf8"));
    if (typeof parsed.url !== "string" || typeof parsed.pid !== "number" || parsed.mode !== "embedded" && parsed.mode !== "standalone") {
      return null;
    }
    return {
      url: parsed.url,
      pid: parsed.pid,
      mode: parsed.mode,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : ""
    };
  } catch {
    return null;
  }
}

// server/transport/unix-websocket.ts
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import net from "node:net";
var WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
var MAX_FRAME_BYTES = 128 * 1024 * 1024;
function encodeClientFrame(opcode, payload) {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length < 65536) headerLength += 2;
  else if (length >= 65536) headerLength += 8;
  const frame = Buffer.allocUnsafe(headerLength + 4 + length);
  frame[0] = 128 | opcode;
  let offset = 2;
  if (length < 126) {
    frame[1] = 128 | length;
  } else if (length < 65536) {
    frame[1] = 128 | 126;
    frame.writeUInt16BE(length, offset);
    offset += 2;
  } else {
    frame[1] = 128 | 127;
    frame.writeBigUInt64BE(BigInt(length), offset);
    offset += 8;
  }
  const mask = randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let index = 0; index < length; index += 1) {
    frame[offset + index] = payload[index] ^ mask[index % 4];
  }
  return frame;
}
var UnixWebSocketClient = class _UnixWebSocketClient extends EventEmitter {
  constructor(socket) {
    super();
    this.upgraded = false;
    this.closed = false;
    this.readingHandshake = true;
    this.rawBuffer = Buffer.alloc(0);
    this.fragmentedOpcode = null;
    this.fragments = [];
    this.socket = socket;
  }
  static connect(options) {
    return new Promise((resolve, reject) => {
      if (!options.socketPath && (!options.host || !options.port)) {
        reject(new Error("WebSocket connection requires a Unix socket path or host and port"));
        return;
      }
      const resolvedSocketPath = options.socketPath ? (() => {
        try {
          return realpathSync(options.socketPath);
        } catch {
          return options.socketPath;
        }
      })() : null;
      const socket = resolvedSocketPath ? net.createConnection({ path: resolvedSocketPath }) : net.createConnection({ host: options.host, port: options.port });
      const client = new _UnixWebSocketClient(socket);
      const key = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
      let settled = false;
      const targetLabel = options.socketPath ? resolvedSocketPath ?? options.socketPath : `${options.host}:${options.port}`;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(() => {
        fail(new Error(`Timed out connecting to WebSocket ${targetLabel}`));
      }, options.connectTimeoutMs ?? 5e3);
      timer.unref?.();
      socket.once("connect", () => {
        const requestPath = options.requestPath ?? "/";
        const extraHeaders = Object.entries(options.headers ?? {}).filter(
          ([name, value]) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) && !/[\r\n]/.test(value)
        ).map(([name, value]) => `${name}: ${value}\r
`).join("");
        socket.write(
          `GET ${requestPath} HTTP/1.1\r
Host: ${options.socketPath ? "localhost" : `${options.host}:${options.port}`}\r
Upgrade: websocket\r
Connection: Upgrade\r
Sec-WebSocket-Key: ${key}\r
Sec-WebSocket-Version: 13\r
` + extraHeaders + "\r\n"
        );
      });
      socket.on("data", (chunk) => {
        client.rawBuffer = client.rawBuffer.length === 0 ? chunk : Buffer.concat([client.rawBuffer, chunk]);
        if (client.readingHandshake) {
          const headerEnd = client.rawBuffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (client.rawBuffer.length > 16384) {
              fail(new Error("WebSocket handshake response header too large"));
            }
            return;
          }
          const header = client.rawBuffer.subarray(0, headerEnd).toString("latin1");
          client.rawBuffer = client.rawBuffer.subarray(headerEnd + 4);
          const lines = header.split("\r\n");
          const statusLine = lines[0] ?? "";
          if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
            fail(new Error(`WebSocket upgrade rejected: ${statusLine}`));
            return;
          }
          const headers = /* @__PURE__ */ new Map();
          for (const line of lines.slice(1)) {
            const separator = line.indexOf(":");
            if (separator === -1) continue;
            headers.set(
              line.slice(0, separator).trim().toLowerCase(),
              line.slice(separator + 1).trim()
            );
          }
          if (headers.get("sec-websocket-accept") !== expectedAccept) {
            fail(new Error("WebSocket upgrade failed: invalid Sec-WebSocket-Accept header"));
            return;
          }
          client.readingHandshake = false;
          client.upgraded = true;
          settled = true;
          clearTimeout(timer);
          resolve(client);
          queueMicrotask(() => client.drainFrames());
          return;
        }
        client.drainFrames();
      });
      socket.on("error", (error) => {
        if (!settled) {
          fail(error);
          return;
        }
        if (!client.closed) client.emit("error", error);
      });
      socket.on("close", () => {
        if (!settled) {
          fail(new Error("Socket closed before the WebSocket handshake completed"));
          return;
        }
        if (!client.closed) {
          client.closed = true;
          client.emit("close", 1006, "");
        }
      });
    });
  }
  static connectUrl(rawUrl, options = {}) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return Promise.reject(new Error(`Invalid WebSocket URL: ${rawUrl}`));
    }
    if (url.protocol !== "ws:") {
      return Promise.reject(new Error(`Unsupported WebSocket protocol: ${url.protocol}`));
    }
    return _UnixWebSocketClient.connect({
      host: url.hostname,
      port: Number(url.port || 80),
      requestPath: `${url.pathname || "/"}${url.search}`,
      connectTimeoutMs: options.connectTimeoutMs,
      headers: options.headers
    });
  }
  sendText(text) {
    if (this.closed || !this.upgraded || this.socket.destroyed) return;
    this.socket.write(encodeClientFrame(1, Buffer.from(text, "utf8")));
  }
  close(code = 1e3, reason = "") {
    if (this.closed) return;
    this.closed = true;
    if (this.upgraded && !this.socket.destroyed) {
      const reasonBuffer = Buffer.from(reason, "utf8").subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuffer.length);
      payload.writeUInt16BE(code, 0);
      reasonBuffer.copy(payload, 2);
      try {
        this.socket.write(encodeClientFrame(8, payload));
      } catch {
      }
      this.socket.end();
    } else {
      this.socket.destroy();
    }
    this.emit("close", code, reason);
  }
  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.emit("close", 1006, "");
  }
  drainFrames() {
    while (!this.closed) {
      if (this.rawBuffer.length < 2) return;
      const first = this.rawBuffer[0];
      const second = this.rawBuffer[1];
      const fin = (first & 128) !== 0;
      const opcode = first & 15;
      const masked = (second & 128) !== 0;
      let payloadLength = second & 127;
      let offset = 2;
      if (payloadLength === 126) {
        if (this.rawBuffer.length < 4) return;
        payloadLength = this.rawBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this.rawBuffer.length < 10) return;
        const length = this.rawBuffer.readBigUInt64BE(2);
        if (length > BigInt(MAX_FRAME_BYTES)) {
          this.protocolError("WebSocket frame is too large");
          return;
        }
        payloadLength = Number(length);
        offset = 10;
      }
      if (payloadLength > MAX_FRAME_BYTES) {
        this.protocolError("WebSocket frame is too large");
        return;
      }
      const maskLength = masked ? 4 : 0;
      const frameLength = offset + maskLength + payloadLength;
      if (this.rawBuffer.length < frameLength) return;
      const mask = masked ? this.rawBuffer.subarray(offset, offset + 4) : null;
      const payloadStart = offset + maskLength;
      const payload = Buffer.from(this.rawBuffer.subarray(payloadStart, frameLength));
      this.rawBuffer = this.rawBuffer.subarray(frameLength);
      if (mask) {
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] = payload[index] ^ mask[index % 4];
        }
      }
      if (opcode === 8) {
        this.handlePeerClose(payload);
        return;
      }
      if (opcode === 9) {
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeClientFrame(10, payload));
        }
        continue;
      }
      if (opcode === 10) continue;
      if (opcode !== 0 && opcode !== 1 && opcode !== 2) continue;
      if (opcode !== 0) {
        if (this.fragmentedOpcode !== null) {
          this.protocolError("Received a new data frame during a fragmented message");
          return;
        }
        this.fragmentedOpcode = opcode;
      } else if (this.fragmentedOpcode === null) {
        this.protocolError("Received an unexpected continuation frame");
        return;
      }
      this.fragments.push(payload);
      if (!fin) continue;
      const fullPayload = Buffer.concat(this.fragments);
      const messageOpcode = this.fragmentedOpcode;
      this.fragments = [];
      this.fragmentedOpcode = null;
      if (messageOpcode === 1) {
        this.emit("message", fullPayload.toString("utf8"));
      }
    }
  }
  handlePeerClose(payload) {
    const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
    const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
    this.closed = true;
    if (!this.socket.destroyed) {
      try {
        this.socket.write(encodeClientFrame(8, payload));
      } catch {
      }
      this.socket.end();
    }
    this.emit("close", code, reason);
  }
  protocolError(message) {
    const error = new Error(message);
    this.closed = true;
    this.socket.destroy();
    this.emit("error", error);
    this.emit("close", 1002, message);
  }
};

// server/adapters/codex/environment.ts
import os3 from "node:os";
import path3 from "node:path";

// server/process-utils.ts
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import os2 from "node:os";
import path2 from "node:path";
async function isExecutable(candidate) {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      await access(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
async function resolveExecutable(configured, fallbackCandidates, defaultNames) {
  const trimmed = configured.trim();
  if (trimmed) {
    if (trimmed.includes("/") || trimmed.includes("\\")) {
      const expanded = trimmed.startsWith("~/") ? path2.join(os2.homedir(), trimmed.slice(2)) : trimmed;
      return await isExecutable(path2.resolve(expanded)) ? path2.resolve(expanded) : null;
    }
  }
  const baseNames = trimmed ? [trimmed] : [...defaultNames];
  const names = process.platform === "win32" ? baseNames.flatMap((name) => /\.(?:exe|cmd|bat)$/i.test(name) ? [name] : [name, `${name}.exe`]) : baseNames;
  const pathDirs = (process.env.PATH ?? process.env.Path ?? "").split(path2.delimiter).map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  const candidates = [
    ...fallbackCandidates,
    ...pathDirs.flatMap((dir) => names.map((name) => path2.join(dir, name)))
  ];
  const seen = /* @__PURE__ */ new Set();
  for (const candidate of candidates) {
    const resolved = path2.resolve(candidate);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    if (await isExecutable(resolved)) return resolved;
  }
  return null;
}

// server/adapters/codex/environment.ts
function macAppExecutable(appName, relative) {
  return path3.join("/Applications", `${appName}.app`, "Contents", ...relative);
}
async function resolveCodexExecutable(configured) {
  const managedCodex = process.env.CODEX_CLI_PATH?.trim() || path3.join(
    os3.homedir(),
    ".codex",
    "packages",
    "app-server-daemon",
    "current",
    "bin",
    "codex"
  );
  return resolveExecutable(
    configured,
    [
      managedCodex,
      macAppExecutable("ChatGPT", [
        "Resources",
        "codex-cli",
        "bin",
        "codex"
      ])
    ],
    ["codex"]
  );
}

// server/adapters/codex/cli-launcher.ts
var TOKEN_ENV_NAME = "PASEO_SHARED_SESSION_TOKEN";
var BROKER_URL_ENV = "PASEO_SHARED_SESSION_BROKER_URL";
function usage() {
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
    "Start Paseo or the Shared Sessions macOS broker first."
  ].join("\n");
}
function parseBrokerConnection(rawUrl) {
  let url;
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
      `Refusing non-loopback Shared Sessions broker endpoint: ${url.hostname}`
    );
  }
  const encodedToken = url.pathname.replace(/^\/+/, "");
  let token;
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
    token
  };
}
async function resolveBrokerConnection() {
  const explicitUrl = process.env[BROKER_URL_ENV]?.trim();
  if (explicitUrl) return parseBrokerConnection(explicitUrl);
  const state = await readBrokerState();
  if (!state?.url) {
    throw new Error(
      "Shared Sessions broker is not running. Open Paseo, or install the macOS desktop integration first."
    );
  }
  return parseBrokerConnection(state.url);
}
async function probeBroker(connection) {
  try {
    const socket = await UnixWebSocketClient.connectUrl(connection.originUrl, {
      connectTimeoutMs: 2e3,
      headers: {
        Authorization: `Bearer ${connection.token}`
      }
    });
    socket.close(1e3, "launcher health probe");
  } catch {
    throw new Error(
      `Shared Sessions broker at ${connection.originUrl} is unreachable or still running an older version. Open Paseo or restart the desktop LaunchAgent.`
    );
  }
}
function hasRemoteOption(args) {
  return args.some(
    (arg) => arg === "--remote" || arg.startsWith("--remote=") || arg === "--remote-auth-token-env" || arg.startsWith("--remote-auth-token-env=")
  );
}
async function run() {
  const args = process.argv.slice(2);
  if (args[0] === "--shared-help") {
    process.stdout.write(`${usage()}
`);
    return 0;
  }
  if (hasRemoteOption(args)) {
    process.stderr.write(
      "[paseo-shared-codex] --remote and --remote-auth-token-env are managed by this launcher.\n"
    );
    return 2;
  }
  const connection = await resolveBrokerConnection();
  await probeBroker(connection);
  const codexCommand = await resolveCodexExecutable(
    process.env.PASEO_SHARED_CODEX_COMMAND?.trim() ?? ""
  );
  if (!codexCommand) {
    throw new Error(
      "Codex CLI was not found. Install Codex Desktop or set PASEO_SHARED_CODEX_COMMAND."
    );
  }
  const child = spawn(
    codexCommand,
    [
      "--remote",
      connection.originUrl,
      "--remote-auth-token-env",
      TOKEN_ENV_NAME,
      ...args
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        [TOKEN_ENV_NAME]: connection.token
      },
      stdio: "inherit",
      shell: false,
      windowsHide: true
    }
  );
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  const onSigterm = () => forward("SIGTERM");
  const onSigint = () => forward("SIGINT");
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (signal) {
          const signalCode = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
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
void run().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[paseo-shared-codex] ${message}
`);
  process.exitCode = 1;
});
