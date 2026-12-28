import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 128 * 1024 * 1024;

export interface BrokerConnectionRoute {
  providerId: string | null;
}

function tokenMatches(actual: string | null, expected: string): boolean {
  if (!actual) return false;
  const actualBuffer = Buffer.from(actual, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length < 65_536) headerLength += 2;
  else if (length >= 65_536) headerLength += 8;
  const frame = Buffer.allocUnsafe(headerLength + length);
  frame[0] = 0x80 | opcode;
  let offset = 2;
  if (length < 126) {
    frame[1] = length;
  } else if (length < 65_536) {
    frame[1] = 126;
    frame.writeUInt16BE(length, offset);
    offset += 2;
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(length), offset);
    offset += 8;
  }
  payload.copy(frame, offset);
  return frame;
}

export class BrokerWebSocket extends EventEmitter {
  private readonly socket: Duplex;
  private rawBuffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragments: Buffer[] = [];
  private closed = false;

  constructor(socket: Duplex, initialHead?: Buffer) {
    super();
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.feed(chunk));
    socket.on("error", (error: Error) => {
      if (!this.closed) this.emit("error", error);
    });
    socket.on("close", () => {
      if (!this.closed) {
        this.closed = true;
        this.emit("close", 1006, "");
      }
    });
    if (initialHead && initialHead.length > 0) {
      queueMicrotask(() => this.feed(initialHead));
    }
  }

  sendText(text: string): void {
    if (this.closed || !this.socket.writable) return;
    this.socket.write(encodeServerFrame(0x1, Buffer.from(text, "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    const reasonBuffer = Buffer.from(reason, "utf8").subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuffer.length);
    payload.writeUInt16BE(code, 0);
    reasonBuffer.copy(payload, 2);
    try {
      this.socket.write(encodeServerFrame(0x8, payload));
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.emit("close", code, reason);
  }

  private feed(chunk: Buffer): void {
    this.rawBuffer =
      this.rawBuffer.length === 0 ? chunk : Buffer.concat([this.rawBuffer, chunk]);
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
      const payload = Buffer.from(
        this.rawBuffer.subarray(payloadStart, frameLength),
      );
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
        if (!this.closed && this.socket.writable) {
          this.socket.write(encodeServerFrame(0xa, payload));
        }
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) continue;
      if (opcode !== 0x0) {
        if (this.fragmentedOpcode !== null) {
          this.protocolError("Unexpected new data frame during fragmentation");
          return;
        }
        this.fragmentedOpcode = opcode;
      } else if (this.fragmentedOpcode === null) {
        this.protocolError("Unexpected continuation frame");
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
    if (this.socket.writable) {
      try {
        this.socket.write(encodeServerFrame(0x8, payload));
        this.socket.end();
      } catch {
        this.socket.destroy();
      }
    }
    this.emit("close", code, reason);
  }

  private protocolError(message: string): void {
    this.closed = true;
    this.socket.destroy();
    this.emit("error", new Error(message));
    this.emit("close", 1002, message);
  }
}

export class BrokerWebSocketServer {
  private readonly server: http.Server;
  private readonly sockets = new Set<BrokerWebSocket>();
  private port: number | null = null;
  private readonly pathToken: string;
  private readonly token: string;

  constructor(
    token: string,
    private readonly onConnection: (
      socket: BrokerWebSocket,
      route: BrokerConnectionRoute,
    ) => void,
  ) {
    this.token = token;
    this.pathToken = `/${token}`;
    this.server = http.createServer((_request, response) => {
      response.writeHead(404);
      response.end();
    });
    this.server.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
  }

  async listen(port = 0): Promise<{ port: number; url: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Broker failed to bind a local TCP port");
    }
    this.port = address.port;
    return {
      port: address.port,
      url: `ws://127.0.0.1:${address.port}${this.pathToken}`,
    };
  }

  close(): void {
    for (const socket of this.sockets) socket.close(1001, "broker stopped");
    this.sockets.clear();
    this.server.close();
  }

  private handleUpgrade(
    request: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const key = request.headers["sec-websocket-key"];
    const upgrade = request.headers.upgrade?.toLowerCase();
    const requestPath = new URL(request.url ?? "/", "http://localhost").pathname;
    let authorized = false;
    let providerId: string | null = null;
    let routeValid = true;
    if (tokenMatches(requestPath, this.pathToken)) {
      authorized = true;
    } else if (requestPath.startsWith(`${this.pathToken}/`)) {
      authorized = true;
      providerId = this.parseProviderRoute(
        requestPath.slice(this.pathToken.length + 1),
      );
      routeValid = providerId !== null;
    } else if (tokenMatches(bearerToken(request.headers.authorization), this.token)) {
      authorized = true;
      const route = requestPath.replace(/^\/+/, "");
      if (route) {
        providerId = this.parseProviderRoute(route);
        routeValid = providerId !== null;
      }
    }
    if (
      upgrade !== "websocket" ||
      typeof key !== "string" ||
      !authorized ||
      !routeValid
    ) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}${WS_GUID}`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const websocket = new BrokerWebSocket(socket, head);
    this.sockets.add(websocket);
    websocket.once("close", () => {
      this.sockets.delete(websocket);
    });
    this.onConnection(websocket, { providerId });
  }

  private parseProviderRoute(rawRoute: string): string | null {
    if (!rawRoute || rawRoute.includes("/")) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRoute).trim();
    } catch {
      return null;
    }
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(decoded) ? decoded : null;
  }
}
