#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-codex-adapter-"));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const modulePath = path.join(tempRoot, "codex-adapter.mjs");
  await build({
    entryPoints: [path.join(rootDir, "server", "adapters", "codex", "codex-adapter.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: modulePath,
  });
  const adapterModule = await import(pathToFileURL(modulePath).href);
  const adapter = new adapterModule.CodexProviderAdapter();

  assert(adapter.manifest.protocolVersion === 1, "Codex manifest protocol version");
  assert(adapter.manifest.providerId === "codex", "Codex provider identity");
  assert(adapter.manifest.sharingMode === "live-shared", "Codex sharing mode");
  for (const capability of [
    "session.live.attach",
    "session.read.observe",
    "session.input.send",
    "session.input.steer",
    "session.permission.respond",
    "session.resume",
    "session.list",
    "session.history.read",
  ]) {
    assert(adapter.manifest.capabilities.includes(capability), `Codex should advertise ${capability}`);
  }
  assert(
    !adapter.manifest.capabilities.includes("session.handoff.controlled"),
    "live-shared Codex adapter must not claim controlled handoff",
  );

  assert(
    adapter.describeClient({ clientInfo: { name: "Paseo", version: "1" } }).adapterId ===
      "paseo",
    "Paseo client classification",
  );
  assert(
    adapter.describeClient({ clientInfo: { name: "codex_desktop" } }).adapterId ===
      "codex-desktop",
    "Desktop client classification",
  );
  assert(
    adapter.describeClient({ clientInfo: { name: "codex-tui" } }).adapterId ===
      "codex-cli",
    "terminal CLI client classification",
  );

  const upstreamInitialize = adapter.prepareUpstreamInitialize({
    clientInfo: { name: "caller" },
    capabilities: { clientFlag: true },
  });
  assert(
    upstreamInitialize.capabilities.experimentalApi === true &&
      upstreamInitialize.capabilities.mcpServerOpenaiFormElicitation === true,
    "Codex initialize capabilities should be normalized by the adapter",
  );

  assert(
    adapter.classifyRequest("thread/loaded/list", {}).kind === "list-attached",
    "loaded list classification",
  );
  assert(
    adapter.classifyRequest("thread/start", {}).kind === "create-session",
    "start classification",
  );
  assert(
    adapter.classifyRequest("thread/fork", {}).kind === "create-session",
    "fork classification",
  );
  const resume = adapter.classifyRequest("thread/resume", { threadId: "thread-1" });
  assert(
    resume.kind === "attach-session" &&
      resume.identity.provider === "codex" &&
      resume.identity.nativeId === "thread-1",
    "resume classification",
  );
  const detach = adapter.classifyRequest("thread/unsubscribe", { threadId: "thread-1" });
  assert(detach.kind === "detach-session", "unsubscribe classification");
  assert(
    adapter.classifyRequest("thread/unsubscribe", {}).kind === "respond",
    "missing unsubscribe ID should produce a local response",
  );
  assert(
    adapter.classifyRequest("thread/shellCommand", { threadId: "thread-1" }).kind ===
      "passthrough",
    "ordinary Codex requests should pass through",
  );

  const result = {
    thread: { id: "thread-1", name: "Initial" },
    collaborationMode: "default",
    turnsBackwardsCursor: "turn-a",
    itemsBackwardsCursor: "item-a",
    itemsRevision: 4,
  };
  const identity = adapter.sessionIdentityFromResult(result);
  assert(identity.provider === "codex" && identity.nativeId === "thread-1", "result identity");
  const initialState = adapter.createOrMergeSessionState(null, result);
  const mergedState = adapter.createOrMergeSessionState(initialState, {
    ...result,
    collaborationMode: "plan",
  });
  assert(
    mergedState.template.collaborationMode === "plan" &&
      mergedState.template.turnsBackwardsCursor === "turn-a",
    "session state should merge top-level Codex response fields",
  );

  const started = adapter.observeNotification(
    {
      method: "thread/started",
      params: { thread: { id: "thread-1", name: "Started", preview: "hello" } },
    },
    () => initialState,
  );
  assert(
    started.kind === "update" &&
      started.state.template.thread.name === "Started" &&
      started.state.template.thread.preview === "hello",
    "thread/started should merge thread fields",
  );
  const renamed = adapter.observeNotification(
    { method: "thread/name/updated", params: { threadId: "thread-1", threadName: "Renamed" } },
    () => initialState,
  );
  assert(
    renamed.kind === "update" && renamed.state.template.thread.name === "Renamed",
    "thread/name/updated should update cached thread metadata",
  );
  const removed = adapter.observeNotification(
    { method: "thread/closed", params: { threadId: "thread-1" } },
    () => initialState,
  );
  assert(removed.kind === "remove" && removed.identity.nativeId === "thread-1", "thread close removal");
  assert(
    adapter.observeNotification(
      { method: "turn/started", params: { threadId: "thread-1" } },
      () => initialState,
    ).kind === "none",
    "unrelated notifications should not mutate session state",
  );

  assert(
    adapter.buildAttachedListResponse(["thread-1"]).data[0] === "thread-1",
    "loaded session list response",
  );
  assert(
    adapter.buildDetachResponse("not-subscribed").status === "notSubscribed",
    "not-subscribed response",
  );
  assert(
    adapter.buildDetachResponse("detached").status === "unsubscribed",
    "detached response",
  );

  const readCalls = [];
  const attachResponse = await adapter.buildAttachResponse({
    clientId: "client-1",
    identity,
    state: initialState,
    params: { excludeTurns: true },
    requestUpstream: async (method, params) => {
      readCalls.push({ method, params });
      return { thread: { id: "thread-1", name: "Hydrated", turns: [{ id: "turn-1" }] } };
    },
  });
  assert(
    readCalls[0]?.method === "thread/read" &&
      readCalls[0]?.params.includeTurns === false,
    "attach should request thread/read with the requested turn policy",
  );
  assert(
    attachResponse.thread.name === "Hydrated" &&
      attachResponse.thread.turns.length === 0,
    "attach should hydrate metadata and honor excludeTurns",
  );
  assert(
    attachResponse.collaborationMode === "default" &&
      attachResponse.turnsBackwardsCursor === "turn-a" &&
      attachResponse.itemsBackwardsCursor === "item-a" &&
      attachResponse.itemsRevision === 4,
    "attach should preserve Codex response compatibility fields",
  );

  const fallbackResponse = await adapter.buildAttachResponse({
    clientId: "client-1",
    identity,
    state: initialState,
    params: {},
    requestUpstream: async () => {
      throw new Error("history unavailable");
    },
  });
  assert(
    fallbackResponse.thread.name === "Initial" &&
      fallbackResponse.collaborationMode === "default",
    "attach should retain cached metadata when history hydration fails",
  );

  const release = adapter.buildReleaseRequest(identity);
  assert(
    release.method === "thread/unsubscribe" &&
      release.params.threadId === "thread-1",
    "Codex release request",
  );

  let invalidResultRejected = false;
  try {
    adapter.sessionIdentityFromResult({});
  } catch (error) {
    invalidResultRejected =
      error instanceof Error && error.code === "invalid_session_result";
  }
  assert(invalidResultRejected, "invalid Codex responses should be rejected");

  const brokerSource = readFileSync(
    path.join(rootDir, "server", "broker", "broker.ts"),
    "utf8",
  );
  for (const codexOnlyToken of [
    "thread/",
    "threadId",
    "collaborationMode",
    "turnsBackwardsCursor",
    "itemsBackwardsCursor",
    "itemsRevision",
  ]) {
    assert(
      !brokerSource.includes(codexOnlyToken),
      `generic broker must not contain Codex-specific token ${codexOnlyToken}`,
    );
  }

  process.stdout.write("Codex provider adapter verification passed.\n");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
