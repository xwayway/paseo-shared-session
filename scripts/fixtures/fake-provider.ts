import type { ClientDescriptor } from "../../server/core/client-presence";
import {
  type ProviderAdapter,
  ProviderAdapterError,
  type ProviderAttachResponseInput,
  type ProviderDetachOutcome,
  type ProviderNotificationDecision,
  type ProviderRequestDecision,
  type ProviderRpcMessage,
  type ProviderRpcResponse,
  type ProviderRuntime,
  type ProviderRuntimeStatus,
  type ProviderUpstreamRequest,
} from "../../server/core/provider-adapter";
import {
  defineProviderCapabilityManifest,
  type ProviderCapabilityManifest,
} from "../../server/core/provider-capabilities";
import {
  ProviderAdapterRegistry,
} from "../../server/core/provider-registry";
import type { SessionIdentity } from "../../server/core/session-registry";

interface FakeState {
  result: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class FakeProviderAdapter implements ProviderAdapter {
  readonly manifest: ProviderCapabilityManifest;

  constructor(readonly providerId: string, displayName = providerId) {
    this.manifest = defineProviderCapabilityManifest({
      providerId,
      displayName,
      sharingMode: "live-shared",
      capabilities: [
        "session.live.attach",
        "session.read.observe",
        "session.input.send",
        "session.resume",
      ],
    });
  }

  describeClient(params: Record<string, unknown>): ClientDescriptor {
    const clientInfo = isRecord(params.clientInfo) ? params.clientInfo : {};
    const name = typeof clientInfo.name === "string" ? clientInfo.name : undefined;
    return {
      providerId: this.providerId,
      adapterId: name ? `fake-${name}` : "fake-client",
      name,
      version:
        typeof clientInfo.version === "string"
          ? clientInfo.version
          : undefined,
    };
  }

  prepareUpstreamInitialize(
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    return { ...params, providerId: this.providerId };
  }

  classifyRequest(
    method: string,
    params: Record<string, unknown>,
  ): ProviderRequestDecision {
    if (method === "shared/loaded/list") return { kind: "list-attached" };
    if (method === "shared/start") return { kind: "create-session" };
    if (method === "shared/resume") {
      const id = typeof params.id === "string" ? params.id : "";
      return id
        ? {
            kind: "attach-session",
            identity: { provider: this.providerId, nativeId: id },
          }
        : { kind: "passthrough" };
    }
    if (method === "shared/unsubscribe") {
      const id = typeof params.id === "string" ? params.id : "";
      return id
        ? {
            kind: "detach-session",
            identity: { provider: this.providerId, nativeId: id },
          }
        : { kind: "respond", result: { detached: false } };
    }
    return { kind: "passthrough" };
  }

  sessionIdentityFromResult(result: unknown): SessionIdentity {
    if (
      !isRecord(result) ||
      !isRecord(result.session) ||
      result.session.provider !== this.providerId ||
      typeof result.session.id !== "string"
    ) {
      throw new ProviderAdapterError(
        "invalid_fake_result",
        "Invalid fake provider session result",
      );
    }
    return { provider: this.providerId, nativeId: result.session.id };
  }

  createOrMergeSessionState(existing: unknown | null, result: unknown): unknown {
    const current = isRecord(existing) ? existing : {};
    const currentResult = isRecord(current.result) ? current.result : {};
    return { result: { ...currentResult, ...(result as Record<string, unknown>) } };
  }

  observeNotification(
    message: ProviderRpcMessage,
    lookup: (identity: SessionIdentity) => unknown | null,
  ): ProviderNotificationDecision {
    if (message.method !== "shared/name" || !isRecord(message.params)) {
      return { kind: "none" };
    }
    const session = isRecord(message.params.session)
      ? message.params.session
      : null;
    if (
      !session ||
      session.provider !== this.providerId ||
      typeof session.id !== "string"
    ) {
      return { kind: "none" };
    }
    const identity: SessionIdentity = {
      provider: this.providerId,
      nativeId: session.id,
    };
    const current = lookup(identity);
    if (!isRecord(current) || !isRecord(current.result)) return { kind: "none" };
    return {
      kind: "update",
      identity,
      state: {
        result: {
          ...current.result,
          name: message.params.name,
        },
      },
    };
  }

  buildAttachedListResponse(nativeSessionIds: readonly string[]): unknown {
    return { sessions: [...nativeSessionIds] };
  }

  buildDetachResponse(outcome: ProviderDetachOutcome): unknown {
    return { detached: outcome === "detached" };
  }

  async buildAttachResponse(input: ProviderAttachResponseInput): Promise<unknown> {
    return (input.state as FakeState).result;
  }

  buildReleaseRequest(identity: SessionIdentity): ProviderUpstreamRequest {
    return {
      method: "shared/release",
      params: { id: identity.nativeId, provider: identity.provider },
    };
  }
}

export class FakeProviderRuntime implements ProviderRuntime {
  endpoint: unknown = undefined;
  connectCalls = 0;
  closeCalls = 0;
  initializedCalls: Array<Record<string, unknown>> = [];
  notifications: Array<{ method: string; params: unknown }> = [];
  responses: ProviderRpcResponse[] = [];
  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  private state: ProviderRuntimeStatus["state"] = "disconnected";
  private stateError: string | null = null;
  private readonly messageListeners = new Set<(message: ProviderRpcMessage) => void>();
  private readonly closedListeners = new Set<() => void>();

  constructor(readonly providerId: string) {}

  configureEndpoint(endpoint: unknown): boolean {
    const changed = this.endpoint !== endpoint;
    this.endpoint = endpoint;
    return changed;
  }

  async connect(
    initializeParams: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.connectCalls += 1;
    this.state = "connected";
    this.stateError = null;
    return {
      provider: this.providerId,
      initializeParams,
    };
  }

  async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === "shared/start" || method === "shared/resume") {
      return {
        session: { provider: this.providerId, id: params.id },
        name: "initial",
      };
    }
    if (method === "shared/release") return { released: true };
    if (method === "test/emit") {
      this.emit({
        jsonrpc: "2.0",
        method: String(params.method ?? "test/notification"),
        params: params.params,
      });
      return { emitted: true };
    }
    if (method === "test/server-request") {
      this.emit({
        jsonrpc: "2.0",
        id: Number(params.id),
        method: String(params.method ?? "test/approval"),
        params: params.params ?? {},
      });
      return { emitted: true };
    }
    if (method === "test/crash") {
      this.state = "disconnected";
      this.stateError = `${this.providerId} runtime crashed`;
      this.emitClosed();
      throw new Error(`${this.providerId} runtime crashed`);
    }
    return { provider: this.providerId, method, params };
  }

  initialized(params: Record<string, unknown>): void {
    this.initializedCalls.push(params);
  }

  notify(method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }

  respond(response: ProviderRpcResponse): void {
    this.responses.push(response);
  }

  close(): void {
    this.closeCalls += 1;
    this.state = "closed";
    this.stateError = null;
  }

  status(): ProviderRuntimeStatus {
    return {
      state: this.state,
      endpoint: typeof this.endpoint === "string" ? this.endpoint : null,
      error: this.stateError,
    };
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

  emit(message: ProviderRpcMessage): void {
    for (const listener of this.messageListeners) listener(message);
  }

  emitClosed(): void {
    for (const listener of this.closedListeners) listener();
  }
}

export function createFakeProviderRegistry(
  providerIds: readonly string[],
  defaultProviderId = providerIds[0]!,
): {
  registry: ProviderAdapterRegistry;
  runtimes: Map<string, FakeProviderRuntime>;
} {
  const registry = new ProviderAdapterRegistry(defaultProviderId);
  const runtimes = new Map<string, FakeProviderRuntime>();
  for (const providerId of providerIds) {
    const runtime = new FakeProviderRuntime(providerId);
    runtimes.set(providerId, runtime);
    registry.register({
      adapter: new FakeProviderAdapter(providerId, providerId.toUpperCase()),
      runtime,
    });
  }
  return { registry, runtimes };
}
