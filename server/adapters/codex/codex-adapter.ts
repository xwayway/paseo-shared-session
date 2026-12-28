import type { ClientDescriptor } from "../../core/client-presence";
import {
  type ProviderAdapter,
  ProviderAdapterError,
  type ProviderAttachResponseInput,
  type ProviderDetachOutcome,
  type ProviderNotificationDecision,
  type ProviderRequestDecision,
  type ProviderRpcMessage,
  type ProviderUpstreamRequest,
} from "../../core/provider-adapter";
import {
  defineProviderCapabilityManifest,
  type ProviderCapabilityManifest,
} from "../../core/provider-capabilities";
import type { SessionIdentity } from "../../core/session-registry";

const CODEX_PROVIDER_ID = "codex";

interface CodexSessionState {
  template: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function codexIdentity(threadId: string): SessionIdentity {
  return { provider: CODEX_PROVIDER_ID, nativeId: threadId };
}

function codexIdentityFromParams(params: Record<string, unknown>): SessionIdentity | null {
  const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  return threadId ? codexIdentity(threadId) : null;
}

function codexState(state: unknown): CodexSessionState | null {
  if (!isRecord(state) || !isRecord(state.template)) return null;
  return { template: state.template };
}

function requireCodexState(state: unknown): CodexSessionState {
  const codex = codexState(state);
  if (!codex) {
    throw new ProviderAdapterError(
      "invalid_session_state",
      "Codex adapter received invalid session state",
    );
  }
  return codex;
}

export const CODEX_PROVIDER_CAPABILITIES: ProviderCapabilityManifest =
  defineProviderCapabilityManifest({
    providerId: CODEX_PROVIDER_ID,
    displayName: "Codex",
    sharingMode: "live-shared",
    capabilities: [
      "session.live.attach",
      "session.read.observe",
      "session.input.send",
      "session.input.steer",
      "session.permission.respond",
      "session.rename",
      "session.fork",
      "session.resume",
      "session.list",
      "session.history.read",
    ],
  });

export class CodexProviderAdapter implements ProviderAdapter {
  readonly manifest = CODEX_PROVIDER_CAPABILITIES;

  describeClient(params: Record<string, unknown>): ClientDescriptor {
    const info = isRecord(params.clientInfo) ? params.clientInfo : {};
    const name = typeof info.name === "string" ? info.name : undefined;
    const title = typeof info.title === "string" ? info.title : undefined;
    const version = typeof info.version === "string" ? info.version : undefined;
    let adapterId = "codex-client";
    if (name?.toLowerCase().includes("paseo")) adapterId = "paseo";
    else if (name?.toLowerCase().includes("desktop")) adapterId = "codex-desktop";
    else if (
      name?.toLowerCase().includes("cli") ||
      name?.toLowerCase().includes("tui")
    ) {
      adapterId = "codex-cli";
    }
    return { adapterId, name, title, version };
  }

  prepareUpstreamInitialize(params: Record<string, unknown>): Record<string, unknown> {
    return {
      ...params,
      capabilities: {
        experimentalApi: true,
        mcpServerOpenaiFormElicitation: true,
      },
    };
  }

  classifyRequest(
    method: string,
    params: Record<string, unknown>,
  ): ProviderRequestDecision {
    if (method === "thread/loaded/list") return { kind: "list-attached" };
    if (method === "thread/start" || method === "thread/fork") {
      return { kind: "create-session" };
    }
    if (method === "thread/resume") {
      const identity = codexIdentityFromParams(params);
      return identity
        ? { kind: "attach-session", identity }
        : { kind: "passthrough" };
    }
    if (method === "thread/unsubscribe") {
      const identity = codexIdentityFromParams(params);
      return identity
        ? { kind: "detach-session", identity }
        : { kind: "respond", result: { status: "notSubscribed" } };
    }
    return { kind: "passthrough" };
  }

  sessionIdentityFromResult(result: unknown): SessionIdentity {
    if (!isRecord(result) || !isRecord(result.thread)) {
      throw new ProviderAdapterError(
        "invalid_session_result",
        "Codex returned an invalid thread response",
      );
    }
    const threadId = result.thread.id;
    if (typeof threadId !== "string" || !threadId) {
      throw new ProviderAdapterError(
        "missing_session_id",
        "Codex returned no thread id",
      );
    }
    return codexIdentity(threadId);
  }

  createOrMergeSessionState(existing: unknown | null, result: unknown): unknown {
    if (!isRecord(result) || !isRecord(result.thread)) {
      throw new ProviderAdapterError(
        "invalid_session_result",
        "Codex returned an invalid thread response",
      );
    }
    const current = existing === null ? null : codexState(existing);
    if (existing !== null && !current) {
      throw new ProviderAdapterError(
        "invalid_session_state",
        "Codex adapter received invalid session state",
      );
    }
    return {
      template: current
        ? { ...current.template, ...result }
        : result,
    } satisfies CodexSessionState;
  }

  observeNotification(
    message: ProviderRpcMessage,
    lookup: (identity: SessionIdentity) => unknown | null,
  ): ProviderNotificationDecision {
    const params = isRecord(message.params) ? message.params : {};
    if (message.method === "thread/started") {
      const thread = params.thread;
      if (!isRecord(thread) || typeof thread.id !== "string" || !thread.id) {
        return { kind: "none" };
      }
      const identity = codexIdentity(thread.id);
      const current = codexState(lookup(identity));
      if (!current) return { kind: "none" };
      return {
        kind: "update",
        identity,
        state: {
          template: {
            ...current.template,
            thread: {
              ...(isRecord(current.template.thread) ? current.template.thread : {}),
              ...thread,
            },
          },
        } satisfies CodexSessionState,
      };
    }

    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    if (!threadId) return { kind: "none" };
    const identity = codexIdentity(threadId);
    if (message.method === "thread/name/updated" && typeof params.threadName === "string") {
      const current = codexState(lookup(identity));
      const thread =
        current && isRecord(current.template.thread)
          ? current.template.thread
          : null;
      if (!current || !thread) return { kind: "none" };
      return {
        kind: "update",
        identity,
        state: {
          template: {
            ...current.template,
            thread: { ...thread, name: params.threadName },
          },
        } satisfies CodexSessionState,
      };
    }
    if (
      message.method === "thread/closed" ||
      message.method === "thread/deleted" ||
      message.method === "thread/archived"
    ) {
      return { kind: "remove", identity };
    }
    return { kind: "none" };
  }

  buildAttachedListResponse(nativeSessionIds: readonly string[]): unknown {
    return { data: [...nativeSessionIds], nextCursor: null };
  }

  buildDetachResponse(outcome: ProviderDetachOutcome): unknown {
    return { status: outcome === "not-subscribed" ? "notSubscribed" : "unsubscribed" };
  }

  async buildAttachResponse(input: ProviderAttachResponseInput): Promise<unknown> {
    if (input.identity.provider !== CODEX_PROVIDER_ID) {
      throw new ProviderAdapterError(
        "provider_mismatch",
        `Codex adapter cannot attach ${input.identity.provider}`,
      );
    }
    const current = requireCodexState(input.state);
    const template = current.template;
    const excludeTurns = input.params.excludeTurns === true;
    let thread = isRecord(template.thread) ? template.thread : {};
    try {
      const read = await input.requestUpstream("thread/read", {
        threadId: input.identity.nativeId,
        includeTurns: !excludeTurns,
      });
      if (isRecord(read) && isRecord(read.thread)) thread = read.thread;
    } catch {
      // The cached thread metadata is still useful if history hydration fails.
    }
    if (excludeTurns) thread = { ...thread, turns: [] };
    return {
      ...template,
      thread,
      collaborationMode:
        "collaborationMode" in template ? template.collaborationMode : null,
      turnsBackwardsCursor:
        "turnsBackwardsCursor" in template ? template.turnsBackwardsCursor : null,
      itemsBackwardsCursor:
        "itemsBackwardsCursor" in template ? template.itemsBackwardsCursor : null,
      itemsRevision:
        "itemsRevision" in template ? template.itemsRevision : null,
    };
  }

  buildReleaseRequest(identity: SessionIdentity): ProviderUpstreamRequest {
    if (identity.provider !== CODEX_PROVIDER_ID) {
      throw new ProviderAdapterError(
        "provider_mismatch",
        `Codex adapter cannot release ${identity.provider}`,
      );
    }
    return {
      method: "thread/unsubscribe",
      params: { threadId: identity.nativeId },
    };
  }
}

export const defaultCodexProviderAdapter = new CodexProviderAdapter();
