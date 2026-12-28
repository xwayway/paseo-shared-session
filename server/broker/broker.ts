import { randomBytes } from "node:crypto";
import { createDefaultProviderRegistry } from "../adapters/default-registry";
import { SHARED_SESSION_DIAGNOSTICS_METHOD } from "../../shared/broker-diagnostics";
import {
  ClientPresence,
  type ClientPresenceSnapshot,
} from "../core/client-presence";
import {
  type ProviderAdapter,
  ProviderRpcError,
  type ProviderRpcMessage,
  type ProviderRuntime,
  type ProviderRuntimeStatus,
} from "../core/provider-adapter";
import type { ProviderCapabilityManifest } from "../core/provider-capabilities";
import { ProviderAdapterRegistry } from "../core/provider-registry";
import {
  SessionRegistry,
  type SessionIdentity,
  sessionKey,
} from "../core/session-registry";
import {
  WriterLeaseManager,
  type WriterLeaseSnapshot,
} from "../core/writer-lease";
import {
  BrokerWebSocketServer,
  type BrokerConnectionRoute,
  type BrokerWebSocket,
} from "./websocket-server";

type RpcId = string | number;
type RpcMessage = ProviderRpcMessage;

interface ClientState {
  id: string;
  providerId: string;
  adapter: ProviderAdapter;
  runtime: ProviderRuntime;
  socket: BrokerWebSocket;
}

export interface SharedSessionBrokerOptions {
  token?: string;
  port?: number;
  registry?: ProviderAdapterRegistry;
}

export interface SharedSessionCoordinationSnapshot {
  providers: ProviderCapabilityManifest[];
  runtimes: Array<ProviderRuntimeStatus & { providerId: string }>;
  clients: ClientPresenceSnapshot[];
  sessions: Array<SessionIdentity & { key: string }>;
  leases: WriterLeaseSnapshot[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorResponse(id: RpcId | undefined, error: unknown): RpcMessage {
  return {
    jsonrpc: "2.0",
    ...(id === undefined ? {} : { id }),
    error,
  };
}

function rpcError(code: number, message: string): ProviderRpcError {
  return new ProviderRpcError({ code, message });
}

export class SharedSessionBroker {
  private readonly token: string;
  private readonly listenPort: number;
  private readonly registry: ProviderAdapterRegistry;
  private readonly runtimeCleanups: Array<() => void> = [];
  private server: BrokerWebSocketServer | null = null;
  private url: string | null = null;
  private startPromise: Promise<string> | null = null;
  private nextClientId = 1;
  private readonly clientsById = new Map<string, ClientState>();
  private readonly presence = new ClientPresence();
  private readonly sessions = new SessionRegistry<unknown>();
  private readonly leases = new WriterLeaseManager();
  private readonly resumeInFlight = new Map<string, Promise<void>>();
  private readonly releaseInFlight = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(options: SharedSessionBrokerOptions = {}) {
    this.token = options.token ?? randomBytes(24).toString("base64url");
    this.listenPort = options.port ?? 0;
    this.registry = options.registry ?? createDefaultProviderRegistry();
    for (const provider of this.registry.entries()) {
      this.runtimeCleanups.push(
        provider.runtime.onMessage((message) => {
          this.handleRuntimeMessage(provider.providerId, message);
        }),
        provider.runtime.onClosed(() => {
          this.handleRuntimeClosed(provider.providerId);
        }),
      );
    }
  }

  getUrl(): string | null {
    return this.url;
  }

  connectedClientCount(): number {
    return this.presence.initializedCount;
  }

  providerCapabilities(): ProviderCapabilityManifest[] {
    return this.registry.manifests();
  }

  coordinationSnapshot(): SharedSessionCoordinationSnapshot {
    return {
      providers: this.providerCapabilities(),
      runtimes: this.registry.entries().map((provider) => ({
        providerId: provider.providerId,
        ...provider.runtime.status(),
      })),
      clients: this.presence.snapshot(),
      sessions: this.sessions.values().map(({ key, provider, nativeId, scope }) => ({
        key,
        provider,
        nativeId,
        ...(scope ? { scope } : {}),
      })),
      leases: this.leases.snapshot(),
    };
  }

  async ensureStarted(endpoint: unknown): Promise<string> {
    if (this.stopped) throw new Error("Shared Session broker is stopped");
    const providerId = this.registry.defaultProviderId;
    const changed = this.registry.configureEndpoint(providerId, endpoint);
    if (changed) this.clearProviderState(providerId, true);
    if (this.url && !this.startPromise) return this.url;
    if (!this.startPromise) {
      this.startPromise = (async () => {
        this.server = new BrokerWebSocketServer(this.token, (socket, route) => {
          this.acceptClient(socket, route);
        });
        const started = await this.server.listen(this.listenPort);
        this.url = started.url;
        return started.url;
      })().catch((error: unknown) => {
        this.startPromise = null;
        throw error;
      });
    }
    return this.startPromise;
  }

  stop(): void {
    this.deactivate();
    this.stopped = true;
  }

  deactivate(): void {
    if (this.stopped) return;
    this.url = null;
    this.server?.close();
    this.server = null;
    this.startPromise = null;
    this.registry.close();
    for (const cleanup of this.runtimeCleanups.splice(0)) cleanup();
    this.clientsById.clear();
    this.presence.clear();
    this.sessions.clear();
    this.leases.clear();
    this.resumeInFlight.clear();
    this.releaseInFlight.clear();
  }

  private acceptClient(
    socket: BrokerWebSocket,
    route: BrokerConnectionRoute,
  ): void {
    let provider;
    try {
      provider = this.registry.resolve(route.providerId);
    } catch (error) {
      socket.close(
        1008,
        error instanceof Error ? error.message : "Unknown provider",
      );
      return;
    }
    const id = `client-${this.nextClientId++}`;
    const client: ClientState = {
      id,
      providerId: provider.providerId,
      adapter: provider.adapter,
      runtime: provider.runtime,
      socket,
    };
    this.clientsById.set(id, client);
    this.presence.register(id, {
      providerId: provider.providerId,
      adapterId: "uninitialized",
    });
    socket.on("message", (text: string) => {
      void this.handleClientMessage(client, text);
    });
    socket.on("close", () => {
      this.dropClient(client);
    });
    socket.on("error", () => {
      // The close handler performs subscription cleanup.
    });
  }

  private async handleClientMessage(client: ClientState, text: string): Promise<void> {
    let message: RpcMessage;
    try {
      message = JSON.parse(text) as RpcMessage;
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      if (process.env.PASEO_SHARED_DEBUG_RPC === "1") {
        process.stderr.write(
          `${client.id} ${client.providerId} ${message.method}\n`,
        );
      }
      if (message.id === undefined) {
        this.handleClientNotification(client, message);
        return;
      }
      try {
        const result = await this.handleClientRequest(client, message);
        client.socket.sendText(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      } catch (error) {
        const rpc =
          error instanceof ProviderRpcError
            ? error.rpcError
            : { code: -32603, message: error instanceof Error ? error.message : String(error) };
        client.socket.sendText(JSON.stringify(errorResponse(message.id, rpc)));
      }
      return;
    }
    if (message.id !== undefined) {
      client.runtime.respond({
        id: message.id,
        ...(message.error !== undefined
          ? { error: message.error }
          : { result: message.result }),
      });
    }
  }

  private handleClientNotification(client: ClientState, message: RpcMessage): void {
    if (message.method === "initialized") {
      client.runtime.initialized(
        isRecord(message.params) ? message.params : {},
      );
      return;
    }
    if (!this.presence.isInitialized(client.id)) return;
    client.runtime.notify(message.method!, message.params);
  }

  private async handleClientRequest(
    client: ClientState,
    message: RpcMessage,
  ): Promise<unknown> {
    const method = message.method!;
    const params = isRecord(message.params) ? message.params : {};
    if (method === SHARED_SESSION_DIAGNOSTICS_METHOD) {
      const snapshot = this.coordinationSnapshot();
      return {
        ...snapshot,
        clients: snapshot.clients.filter(
          (entry) => entry.clientId !== client.id,
        ),
      };
    }
    if (method === "initialize") {
      if (this.presence.isInitialized(client.id)) {
        throw rpcError(-32600, "Already initialized");
      }
      this.presence.updateDescriptor(client.id, {
        providerId: client.providerId,
        ...client.adapter.describeClient(params),
      });
      const result = await client.runtime.connect(
        client.adapter.prepareUpstreamInitialize(params),
      );
      this.presence.markInitialized(client.id);
      return result;
    }
    if (!this.presence.isInitialized(client.id)) {
      throw rpcError(-32600, "Not initialized");
    }

    const decision = client.adapter.classifyRequest(method, params);
    if (decision.kind === "respond") return decision.result;
    if (decision.kind === "list-attached") {
      return client.adapter.buildAttachedListResponse(
        (this.presence.get(client.id)?.sessionKeys ?? [])
          .map((key) => this.sessions.getByKey(key)?.nativeId)
          .filter((nativeId): nativeId is string => Boolean(nativeId)),
      );
    }
    if (decision.kind === "create-session") {
      const result = await client.runtime.request(method, params);
      this.registerSessionResult(client, result);
      return result;
    }
    if (decision.kind === "attach-session") {
      this.assertProvider(client, decision.identity);
      return this.resumeSession(client, method, params, decision.identity);
    }
    if (decision.kind === "detach-session") {
      this.assertProvider(client, decision.identity);
      return this.unsubscribeSession(client, decision.identity);
    }
    return client.runtime.request(method, params);
  }

  private assertProvider(client: ClientState, identity: SessionIdentity): void {
    if (identity.provider !== client.providerId) {
      throw rpcError(
        -32602,
        `Client provider ${client.providerId} cannot access ${identity.provider} session`,
      );
    }
  }

  private handleRuntimeMessage(providerId: string, message: RpcMessage): void {
    if (typeof message.method !== "string") return;
    if (message.id === undefined) {
      this.observeNotification(providerId, message);
    }
    this.broadcast(providerId, message);
  }

  private observeNotification(providerId: string, message: RpcMessage): void {
    const adapter = this.registry.adapter(providerId);
    const decision = adapter.observeNotification(message, (identity) => {
      if (identity.provider !== providerId) return null;
      return this.sessions.get(identity)?.metadata ?? null;
    });
    if (decision.kind === "update") {
      if (decision.identity.provider === providerId) {
        this.sessions.setMetadata(decision.identity, decision.state);
      }
      return;
    }
    if (decision.kind === "remove") {
      if (decision.identity.provider !== providerId) return;
      const key = sessionKey(decision.identity);
      for (const clientId of this.presence.sessionClients(key)) {
        this.presence.detachSession(clientId, key);
      }
      this.leases.discard(key);
      this.sessions.delete(decision.identity);
    }
  }

  private broadcast(providerId: string, message: RpcMessage): void {
    const payload = JSON.stringify(message);
    for (const client of this.clientsById.values()) {
      if (
        client.providerId === providerId &&
        this.presence.isInitialized(client.id)
      ) {
        client.socket.sendText(payload);
      }
    }
  }

  private registerSessionResult(client: ClientState, result: unknown): string {
    const identity = client.adapter.sessionIdentityFromResult(result);
    this.assertProvider(client, identity);
    const key = sessionKey(identity);
    const existing = this.sessions.get(identity);
    const state = client.adapter.createOrMergeSessionState(
      existing?.metadata ?? null,
      result,
    );
    this.sessions.upsert(identity, state);
    this.attachParticipant(client.id, key);
    return key;
  }

  private attachParticipant(clientId: string, key: string): void {
    this.presence.attachSession(clientId, key);
    this.leases.attach(key, clientId);
  }

  private async resumeSession(
    client: ClientState,
    method: string,
    params: Record<string, unknown>,
    identity: SessionIdentity,
  ): Promise<unknown> {
    const key = sessionKey(identity);
    const release = this.releaseInFlight.get(key);
    if (release) await release;
    const existing = this.sessions.get(identity);
    if (existing && !this.leases.isReleasing(key)) {
      return this.buildAttachResponse(
        client,
        identity,
        existing.metadata,
        params,
      );
    }
    const inflight = this.resumeInFlight.get(key);
    if (inflight) {
      await inflight;
      return this.buildAttachResponse(
        client,
        identity,
        this.sessions.get(identity)?.metadata ?? null,
        params,
      );
    }
    const request = client.runtime.request(method, params).then((result) => {
      this.registerSessionResult(client, result);
    });
    this.resumeInFlight.set(key, request);
    try {
      await request;
      return this.buildAttachResponse(
        client,
        identity,
        this.sessions.get(identity)?.metadata ?? null,
        params,
      );
    } finally {
      if (this.resumeInFlight.get(key)) {
        this.resumeInFlight.delete(key);
      }
    }
  }

  private async buildAttachResponse(
    client: ClientState,
    identity: SessionIdentity,
    state: unknown | null,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (state === null) {
      throw rpcError(
        -32603,
        `${client.adapter.manifest.displayName} session is not registered`,
      );
    }
    const key = sessionKey(identity);
    const response = await client.adapter.buildAttachResponse({
      clientId: client.id,
      identity,
      state,
      params,
      requestUpstream: (method, requestParams) =>
        client.runtime.request(method, requestParams),
    });
    this.attachParticipant(client.id, key);
    return response;
  }

  private async unsubscribeSession(
    client: ClientState,
    identity: SessionIdentity,
  ): Promise<unknown> {
    const key = sessionKey(identity);
    if (!this.presence.detachSession(client.id, key)) {
      return client.adapter.buildDetachResponse("not-subscribed");
    }
    const detached = this.leases.detach(key, client.id);
    if (!this.sessions.get(identity)) {
      return client.adapter.buildDetachResponse("detached");
    }
    if (detached && !detached.empty) {
      return client.adapter.buildDetachResponse("detached");
    }
    await this.releaseSession(identity);
    return client.adapter.buildDetachResponse("detached");
  }

  private releaseSession(identity: SessionIdentity): Promise<void> {
    const key = sessionKey(identity);
    const existing = this.releaseInFlight.get(key);
    if (existing) return existing;
    const token = this.leases.beginRelease(key);
    if (token === null) return Promise.resolve();
    const adapter = this.registry.adapterForSession(identity);
    const runtime = this.registry.runtimeForSession(identity);
    const upstreamRequest = adapter.buildReleaseRequest(identity);
    const release = runtime
      .request(upstreamRequest.method, upstreamRequest.params)
      .then(() => {
        this.sessions.delete(identity);
        this.leases.completeRelease(key, token, true);
      })
      .catch((error: unknown) => {
        this.leases.completeRelease(key, token, false);
        throw error;
      })
      .then(() => {
        // The upstream release request completed successfully.
      })
      .finally(() => {
        this.releaseInFlight.delete(key);
      });
    this.releaseInFlight.set(key, release);
    return release;
  }

  private dropClient(client: ClientState): void {
    const presence = this.presence.remove(client.id);
    if (!this.clientsById.delete(client.id) || !presence) return;
    const providerClients = [...this.clientsById.values()].filter(
      (entry) => entry.providerId === client.providerId,
    );
    if (providerClients.length === 0) {
      client.runtime.close();
      this.clearProviderState(client.providerId, false);
      return;
    }
    for (const key of presence.sessionKeys) {
      const detached = this.leases.detach(key, client.id);
      if (!detached?.empty) continue;
      const session = this.sessions.getByKey(key);
      if (!session) continue;
      void this.releaseSession({
        provider: session.provider,
        nativeId: session.nativeId,
        ...(session.scope ? { scope: session.scope } : {}),
      }).catch(() => undefined);
    }
  }

  private handleRuntimeClosed(providerId: string): void {
    this.clearProviderState(providerId, true);
  }

  private clearProviderState(providerId: string, closeClients: boolean): void {
    const affectedClients = [...this.clientsById.values()].filter(
      (client) => client.providerId === providerId,
    );
    for (const session of this.sessions.values()) {
      if (session.provider !== providerId) continue;
      const key = session.key;
      for (const clientId of this.presence.sessionClients(key)) {
        this.presence.detachSession(clientId, key);
      }
      this.leases.discard(key);
      this.resumeInFlight.delete(key);
      this.releaseInFlight.delete(key);
      this.sessions.delete({
        provider: session.provider,
        nativeId: session.nativeId,
        ...(session.scope ? { scope: session.scope } : {}),
      });
    }
    if (!closeClients) return;
    for (const client of affectedClients) {
      this.clientsById.delete(client.id);
      this.presence.remove(client.id);
      client.socket.close(
        1011,
        `${client.adapter.manifest.displayName} runtime connection closed`,
      );
    }
  }
}
