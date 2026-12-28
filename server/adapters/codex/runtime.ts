import { UnixWebSocketClient } from "../../transport/unix-websocket";
import {
  type ProviderRpcMessage,
  ProviderRpcError,
  type ProviderRpcResponse,
  type ProviderRuntime,
  type ProviderRuntimeConnectionState,
  type ProviderRuntimeStatus,
} from "../../core/provider-adapter";

interface PendingUpstreamRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class CodexProviderRuntime implements ProviderRuntime {
  private socketPath: string | null = null;
  private socket: UnixWebSocketClient | null = null;
  private connecting: Promise<Record<string, unknown>> | null = null;
  private initializeResult: Record<string, unknown> | null = null;
  private initializedSent = false;
  private connectionState: ProviderRuntimeConnectionState = "disconnected";
  private lastError: string | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingUpstreamRequest>();
  private readonly activeServerRequests = new Set<string>();
  private readonly messageListeners = new Set<(message: ProviderRpcMessage) => void>();
  private readonly closedListeners = new Set<() => void>();

  configureEndpoint(endpoint: unknown): boolean {
    if (typeof endpoint !== "string" || !endpoint.trim()) {
      throw new ProviderRpcError({
        code: -32602,
        message: "Codex runtime endpoint must be a non-empty socket path",
      });
    }
    const normalized = endpoint.trim();
    const changed = this.socketPath !== normalized;
    if (this.socketPath && this.socketPath !== normalized) {
      this.close();
    }
    this.socketPath = normalized;
    return changed;
  }

  connect(initializeParams: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.initializeResult) return Promise.resolve(this.initializeResult);
    if (this.connecting) return this.connecting;
    if (!this.socketPath) {
      return Promise.reject(
        new ProviderRpcError({
          code: -32603,
          message: "Codex daemon socket is not configured",
        }),
      );
    }
    this.connecting = (async () => {
      this.connectionState = "connecting";
      this.lastError = null;
      const socket = await UnixWebSocketClient.connect({
        socketPath: this.socketPath!,
        connectTimeoutMs: 5_000,
      });
      this.socket = socket;
      this.initializedSent = false;
      this.connectionState = "initializing";
      socket.on("message", (text: string) => this.handleMessage(socket, text));
      socket.on("error", () => {
        if (this.socket === socket) this.handleUnexpectedClose(socket);
      });
      socket.on("close", () => {
        if (this.socket === socket) this.handleUnexpectedClose(socket);
      });
      const result = await this.request("initialize", initializeParams);
      if (!isRecord(result)) {
        throw new ProviderRpcError({
          code: -32603,
          message: "Codex daemon returned an invalid initialize response",
        });
      }
      this.initializeResult = result;
      this.connectionState = "connected";
      return result;
    })().catch((error: unknown) => {
      this.connecting = null;
      this.connectionState = "disconnected";
      this.lastError = error instanceof Error ? error.message : String(error);
      if (this.socket) {
        const socket = this.socket;
        this.socket = null;
        socket.close(1000, "Codex initialize failed");
      }
      throw error;
    });
    return this.connecting;
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.socket) {
      return Promise.reject(
        new ProviderRpcError({
          code: -32603,
          message: "Codex daemon connection is unavailable",
        }),
      );
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  initialized(params: Record<string, unknown>): void {
    if (this.initializedSent) return;
    this.initializedSent = true;
    this.send({ jsonrpc: "2.0", method: "initialized", params });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  respond(response: ProviderRpcResponse): void {
    if (!this.activeServerRequests.delete(String(response.id))) return;
    this.send({
      jsonrpc: "2.0",
      id: response.id,
      ...(response.error !== undefined
        ? { error: response.error }
        : { result: response.result }),
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.connecting = null;
    this.initializeResult = null;
    this.initializedSent = false;
    this.connectionState = "closed";
    this.lastError = null;
    this.rejectPending("Codex runtime connection closed");
    this.activeServerRequests.clear();
    socket?.close(1000, "Codex runtime closed");
  }

  onMessage(listener: (message: ProviderRpcMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClosed(listener: () => void): () => void {
    this.closedListeners.add(listener);
    return () => {
      this.closedListeners.delete(listener);
    };
  }

  status(): ProviderRuntimeStatus {
    return {
      state: this.connectionState,
      endpoint: this.socketPath,
      error: this.lastError,
    };
  }

  private send(message: Record<string, unknown>): void {
    if (!this.socket) {
      throw new ProviderRpcError({
        code: -32603,
        message: "Codex daemon connection is unavailable",
      });
    }
    this.socket.sendText(JSON.stringify(message));
  }

  private handleMessage(socket: UnixWebSocketClient, text: string): void {
    if (this.socket !== socket) return;
    let message: ProviderRpcMessage;
    try {
      message = JSON.parse(text) as ProviderRpcMessage;
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.activeServerRequests.add(String(message.id));
      }
      for (const listener of this.messageListeners) listener(message);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error !== undefined) pending.reject(new ProviderRpcError(message.error));
    else pending.resolve(message.result);
  }

  private handleUnexpectedClose(socket: UnixWebSocketClient): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.connecting = null;
    this.initializeResult = null;
    this.initializedSent = false;
    this.connectionState = "disconnected";
    this.lastError = "Codex daemon connection closed";
    this.rejectPending("Codex daemon connection closed");
    this.activeServerRequests.clear();
    for (const listener of this.closedListeners) listener();
  }

  private rejectPending(message: string): void {
    const error = new ProviderRpcError({ code: -32603, message });
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
