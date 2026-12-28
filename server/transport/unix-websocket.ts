import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import net from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 128 * 1024 * 1024;

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length < 65_536) headerLength += 2;
  else if (length >= 65_536) headerLength += 8;
  const frame = Buffer.allocUnsafe(headerLength + 4 + length);
  frame[0] = 0x80 | opcode;
  let offset = 2;
  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length < 65_536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, offset);
    offset += 2;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), offset);
    offset += 8;
  }
  const mask = randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let index = 0; index < length; index += 1) {
    frame[offset + index] = payload[index]! ^ mask[index % 4]!;
  }
  return frame;
}

export interface ConnectUnixSocketOptions {
  socketPath?: string;
  host?: string;
  port?: number;
  connectTimeoutMs?: number;
  requestPath?: string;
  headers?: Readonly<Record<string, string>>;
}

export class UnixWebSocketClient extends EventEmitter {
  private readonly socket: net.Socket;
  private upgraded = false;
  private closed = false;
  private readingHandshake = true;
  private rawBuffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragments: Buffer[] = [];

  private constructor(socket: net.Socket) {
    super();
    this.socket = socket;
  }

  static connect(options: ConnectUnixSocketOptions): Promise<UnixWebSocketClient> {
    return new Promise((resolve, reject) => {
      if (!options.socketPath && (!options.host || !options.port)) {
        reject(new Error("WebSocket connection requires a Unix socket path or host and port"));
        return;
      }
      const resolvedSocketPath = options.socketPath
        ? (() => {
            try {
              return realpathSync(options.socketPath);
            } catch {
              return options.socketPath;
            }
          })()
        : null;
      const socket = resolvedSocketPath
        ? net.createConnection({ path: resolvedSocketPath })
        : net.createConnection({ host: options.host!, port: options.port! });
      const client = new UnixWebSocketClient(socket);
      const key = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(`${key}${WS_GUID}`)
        .digest("base64");
      let settled = false;
      const targetLabel = options.socketPath
        ? resolvedSocketPath ?? options.socketPath
        : `${options.host}:${options.port}`;

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(() => {
        fail(new Error(`Timed out connecting to WebSocket ${targetLabel}`));
      }, options.connectTimeoutMs ?? 5_000);
      timer.unref?.();

      socket.once("connect", () => {
        const requestPath = options.requestPath ?? "/";
        const extraHeaders = Object.entries(options.headers ?? {})
          .filter(
            ([name, value]) =>
              /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) &&
              !/[\r\n]/.test(value),
          )
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("");
        socket.write(
          `GET ${requestPath} HTTP/1.1\r\n` +
            `Host: ${options.socketPath ? "localhost" : `${options.host}:${options.port}`}\r\n` +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Key: ${key}\r\n` +
            "Sec-WebSocket-Version: 13\r\n" +
            extraHeaders +
            "\r\n",
        );
      });

      socket.on("data", (chunk: Buffer) => {
        client.rawBuffer =
          client.rawBuffer.length === 0 ? chunk : Buffer.concat([client.rawBuffer, chunk]);
        if (client.readingHandshake) {
          const headerEnd = client.rawBuffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (client.rawBuffer.length > 16_384) {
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
          const headers = new Map<string, string>();
          for (const line of lines.slice(1)) {
            const separator = line.indexOf(":");
            if (separator === -1) continue;
            headers.set(
              line.slice(0, separator).trim().toLowerCase(),
              line.slice(separator + 1).trim(),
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

  static connectUrl(
    rawUrl: string,
    options: Pick<ConnectUnixSocketOptions, "connectTimeoutMs" | "headers"> = {},
  ): Promise<UnixWebSocketClient> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return Promise.reject(new Error(`Invalid WebSocket URL: ${rawUrl}`));
    }
    if (url.protocol !== "ws:") {
      return Promise.reject(new Error(`Unsupported WebSocket protocol: ${url.protocol}`));
    }
    return UnixWebSocketClient.connect({
      host: url.hostname,
      port: Number(url.port || 80),
      requestPath: `${url.pathname || "/"}${url.search}`,
      connectTimeoutMs: options.connectTimeoutMs,
      headers: options.headers,
    });
  }

  sendText(text: string): void {
    if (this.closed || !this.upgraded || this.socket.destroyed) return;
    this.socket.write(encodeClientFrame(0x1, Buffer.from(text, "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    if (this.upgraded && !this.socket.destroyed) {
      const reasonBuffer = Buffer.from(reason, "utf8").subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuffer.length);
      payload.writeUInt16BE(code, 0);
      reasonBuffer.copy(payload, 2);
      try {
        this.socket.write(encodeClientFrame(0x8, payload));
      } catch {
        // The peer may already have closed the connection.
      }
      this.socket.end();
    } else {
      this.socket.destroy();
    }
    this.emit("close", code, reason);
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.emit("close", 1006, "");
  }

  private drainFrames(): void {
    while (!this.closed) {
      if (this.rawBuffer.length < 2) return;
      const first = this.rawBuffer[0]!;
      const second = this.rawBuffer[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLength = second & 0x7f;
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
          payload[index] = payload[index]! ^ mask[index % 4]!;
        }
      }

      if (opcode === 0x8) {
        this.handlePeerClose(payload);
        return;
      }
      if (opcode === 0x9) {
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeClientFrame(0xa, payload));
        }
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) continue;

      if (opcode !== 0x0) {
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
      if (messageOpcode === 0x1) {
        this.emit("message", fullPayload.toString("utf8"));
      }
    }
  }

  private handlePeerClose(payload: Buffer): void {
    const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
    const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
    this.closed = true;
    if (!this.socket.destroyed) {
      try {
        this.socket.write(encodeClientFrame(0x8, payload));
      } catch {
        // Best-effort close acknowledgement.
      }
      this.socket.end();
    }
    this.emit("close", code, reason);
  }

  private protocolError(message: string): void {
    const error = new Error(message);
    this.closed = true;
    this.socket.destroy();
    this.emit("error", error);
    this.emit("close", 1002, message);
  }
}
