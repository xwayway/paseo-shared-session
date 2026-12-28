import { UnixWebSocketClient } from "../../transport/unix-websocket";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class CodexSocketRpcClient {
  private readonly socket: UnixWebSocketClient;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;

  private constructor(socket: UnixWebSocketClient) {
    this.socket = socket;
    socket.on("message", (text: string) => this.handleMessage(text));
    socket.on("error", (error: Error) => this.rejectAll(error));
    socket.on("close", () => {
      this.closed = true;
      this.rejectAll(new Error("Codex daemon connection closed"));
    });
  }

  static async connect(
    socketPath: string,
    options: { timeoutMs?: number; clientName?: string } = {},
  ): Promise<CodexSocketRpcClient> {
    const socket = await UnixWebSocketClient.connect({
      socketPath,
      connectTimeoutMs: Math.min(options.timeoutMs ?? 6_000, 5_000),
    });
    const client = new CodexSocketRpcClient(socket);
    await client.rpc(
      "initialize",
      {
        clientInfo: {
          name: options.clientName ?? "paseo-shared-session",
          version: "1.0.0",
        },
        capabilities: { experimentalApi: true },
      },
      options.timeoutMs,
    );
    return client;
  }

  rpc(method: string, params: Record<string, unknown>, timeoutMs = 6_000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Codex daemon connection is closed"));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out calling Codex ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.sendText(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.close(1000, "discovery complete");
    this.rejectAll(new Error("Codex daemon connection closed"));
  }

  private handleMessage(text: string): void {
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      const message = JSON.parse(trimmed) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof message.id !== "number") return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        waiter.reject(new Error(message.error.message ?? "Codex JSON-RPC error"));
      } else {
        waiter.resolve(message.result);
      }
    } catch {
      // Ignore non-JSON or server-initiated notification frames.
    }
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }
}
