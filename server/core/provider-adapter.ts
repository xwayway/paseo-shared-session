import type { ClientDescriptor } from "./client-presence";
import type { ProviderCapabilityManifest } from "./provider-capabilities";
import type { SessionIdentity } from "./session-registry";

export interface ProviderRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface ProviderRpcResponse {
  id: string | number;
  result?: unknown;
  error?: unknown;
}

export type ProviderRequestDecision =
  | { kind: "passthrough" }
  | { kind: "list-attached" }
  | { kind: "create-session" }
  | { kind: "attach-session"; identity: SessionIdentity }
  | { kind: "detach-session"; identity: SessionIdentity }
  | { kind: "respond"; result: unknown };

export type ProviderNotificationDecision =
  | { kind: "none" }
  | { kind: "update"; identity: SessionIdentity; state: unknown }
  | { kind: "remove"; identity: SessionIdentity };

export type ProviderDetachOutcome = "not-subscribed" | "detached";

export type ProviderRuntimeConnectionState =
  | "disconnected"
  | "connecting"
  | "initializing"
  | "connected"
  | "closed";

export interface ProviderRuntimeStatus {
  state: ProviderRuntimeConnectionState;
  endpoint: string | null;
  error: string | null;
}

export interface ProviderAttachResponseInput {
  clientId: string;
  identity: SessionIdentity;
  state: unknown;
  params: Record<string, unknown>;
  requestUpstream(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface ProviderUpstreamRequest {
  method: string;
  params: Record<string, unknown>;
}

export interface ProviderAdapter {
  readonly manifest: ProviderCapabilityManifest;
  describeClient(params: Record<string, unknown>): ClientDescriptor;
  prepareUpstreamInitialize(
    params: Record<string, unknown>,
  ): Record<string, unknown>;
  classifyRequest(
    method: string,
    params: Record<string, unknown>,
  ): ProviderRequestDecision;
  sessionIdentityFromResult(result: unknown): SessionIdentity;
  createOrMergeSessionState(existing: unknown | null, result: unknown): unknown;
  observeNotification(
    message: ProviderRpcMessage,
    lookup: (identity: SessionIdentity) => unknown | null,
  ): ProviderNotificationDecision;
  buildAttachedListResponse(nativeSessionIds: readonly string[]): unknown;
  buildDetachResponse(outcome: ProviderDetachOutcome): unknown;
  buildAttachResponse(input: ProviderAttachResponseInput): Promise<unknown>;
  buildReleaseRequest(identity: SessionIdentity): ProviderUpstreamRequest;
}

export interface ProviderRuntime {
  configureEndpoint?(endpoint: unknown): boolean | void;
  connect(initializeParams: Record<string, unknown>): Promise<Record<string, unknown>>;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  initialized(params: Record<string, unknown>): void;
  notify(method: string, params: unknown): void;
  respond(response: ProviderRpcResponse): void;
  close(): void;
  status(): ProviderRuntimeStatus;
  onMessage(listener: (message: ProviderRpcMessage) => void): () => void;
  onClosed(listener: () => void): () => void;
}

export interface ProviderRegistration {
  adapter: ProviderAdapter;
  runtime: ProviderRuntime;
}

export class ProviderAdapterError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class ProviderRpcError extends Error {
  constructor(readonly rpcError: unknown) {
    const message =
      rpcError &&
      typeof rpcError === "object" &&
      "message" in rpcError &&
      typeof (rpcError as { message?: unknown }).message === "string"
        ? (rpcError as { message: string }).message
        : "Provider JSON-RPC error";
    super(message);
  }
}
