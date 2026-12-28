#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import WebSocket from "ws";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-provider-registry-"));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const value = predicate();
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });
}

class RpcClient {
  constructor(socket, providerId) {
    this.socket = socket;
    this.providerId = providerId;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.closed = false;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString("utf8"));
      if (typeof message.id === "number" && message.method === undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
        return;
      }
      this.notifications.push(message);
    });
    socket.on("close", () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`${providerId} client closed`));
      }
      this.pending.clear();
    });
  }

  static connect(url, providerId) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(new RpcClient(socket, providerId)));
      socket.once("error", reject);
    });
  }

  call(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 5_000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  respond(id, result) {
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  close() {
    this.socket.close();
  }
}

try {
  const fixturePath = path.join(rootDir, "scripts", "fixtures", "fake-provider.ts");
  const brokerPath = path.join(rootDir, "server", "broker", "broker.ts");
  const harnessPath = path.join(tempRoot, "harness.ts");
  writeFileSync(
    harnessPath,
    [
      `export { createFakeProviderRegistry } from ${JSON.stringify(fixturePath)};`,
      `export { SharedSessionBroker } from ${JSON.stringify(brokerPath)};`,
      `export { SHARED_SESSION_DIAGNOSTICS_METHOD } from ${JSON.stringify(path.join(rootDir, "shared", "broker-diagnostics.ts"))};`,
    ].join("\n"),
  );
  const modulePath = path.join(tempRoot, "harness.mjs");
  await build({
    entryPoints: [harnessPath],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: modulePath,
  });
  const harness = await import(pathToFileURL(modulePath).href);
  const { registry, runtimes } = harness.createFakeProviderRegistry(["alpha", "beta"]);
  const broker = new harness.SharedSessionBroker({ registry });
  const defaultUrl = await broker.ensureStarted("memory://alpha");
  const parsed = new URL(defaultUrl);
  const alphaUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}/alpha`;
  const betaUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}/beta`;
  const invalidUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}/unknown`;

  let invalidCloseCode = null;
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(invalidUrl);
    const timer = setTimeout(
      () => reject(new Error("unknown provider was not rejected")),
      3_000,
    );
    socket.once("close", (code) => {
      clearTimeout(timer);
      invalidCloseCode = code;
      resolve();
    });
    socket.once("error", () => {
      // A policy close can surface as an error before close.
    });
  });
  assert(invalidCloseCode === 1008, "unknown provider route should close with policy violation");

  const alpha = await RpcClient.connect(alphaUrl, "alpha");
  const beta = await RpcClient.connect(betaUrl, "beta");
  await alpha.call("initialize", {
    clientInfo: { name: "alpha-client", version: "1" },
  });
  beta.notifications.length = 0;
  await beta.call("initialize", {
    clientInfo: { name: "beta-client", version: "1" },
  });
  const alphaRuntime = runtimes.get("alpha");
  const betaRuntime = runtimes.get("beta");
  assert(alphaRuntime.connectCalls === 1, "alpha runtime should initialize independently");
  assert(betaRuntime.connectCalls === 1, "beta runtime should initialize independently");
  assert(alphaRuntime.endpoint === "memory://alpha", "default endpoint should configure only alpha runtime");
  assert(betaRuntime.endpoint === undefined, "beta runtime endpoint must remain independent");

  alpha.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
  beta.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
  await waitFor(
    () =>
      alphaRuntime.initializedCalls.length === 1 &&
      betaRuntime.initializedCalls.length === 1,
    2_000,
    "independent initialized notifications",
  );

  let snapshot = broker.coordinationSnapshot();
  assert(snapshot.providers.length === 2, "registry should expose both capability manifests");
  assert(
    snapshot.providers.map((provider) => provider.providerId).join(",") === "alpha,beta",
    "provider manifests should be registered independently",
  );

  const alphaStart = await alpha.call("shared/start", { id: "same-native-id" });
  const betaStart = await beta.call("shared/start", { id: "same-native-id" });
  assert(alphaStart.session.provider === "alpha", "alpha request must reach alpha runtime");
  assert(betaStart.session.provider === "beta", "same method must route to beta runtime");
  snapshot = broker.coordinationSnapshot();
  assert(snapshot.sessions.length === 2, "same native ID must produce provider-scoped sessions");
  assert(snapshot.leases.length === 2, "each provider must own an independent writer lease");
  const diagnosticsClient = await RpcClient.connect(defaultUrl, "diagnostics");
  const diagnostics = await diagnosticsClient.call(
    harness.SHARED_SESSION_DIAGNOSTICS_METHOD,
    {},
  );
  assert(diagnostics.providers.length === 2, "diagnostics should include both providers");
  assert(
    diagnostics.runtimes.find((runtime) => runtime.providerId === "alpha")?.state ===
      "connected" &&
      diagnostics.runtimes.find((runtime) => runtime.providerId === "alpha")?.endpoint ===
        "memory://alpha",
    "diagnostics should expose alpha runtime connection details",
  );
  assert(
    diagnostics.runtimes.find((runtime) => runtime.providerId === "beta")?.state ===
      "connected",
    "diagnostics should expose beta runtime connection details",
  );
  assert(
    diagnostics.clients.length === 2 &&
      !diagnostics.clients.some((client) => client.adapterId === "fake-diagnostics"),
    "diagnostics should return active clients without its own probe connection",
  );
  assert(
    diagnostics.sessions.length === 2 && diagnostics.leases.length === 2,
    "diagnostics should expose provider-scoped sessions and leases",
  );
  diagnosticsClient.close();

  await alpha.call("test/emit", {
    method: "shared/name",
    params: {
      session: { provider: "alpha", id: "same-native-id" },
      name: "alpha-event",
    },
  });
  await waitFor(
    () => alpha.notifications.some((message) => message.method === "shared/name"),
    2_000,
    "alpha notification",
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert(
    !beta.notifications.some((message) => message.method === "shared/name"),
    "alpha notifications must not leak to beta clients",
  );

  await alpha.call("test/server-request", { id: 17, method: "test/approval" });
  await waitFor(
    () => alpha.notifications.some((message) => message.id === 17 && message.method === "test/approval"),
    2_000,
    "alpha server request",
  );
  alpha.respond(17, { approved: "alpha" });
  await waitFor(
    () => alphaRuntime.responses.length === 1,
    2_000,
    "alpha server response",
  );
  assert(
    alphaRuntime.responses[0].id === 17 &&
      alphaRuntime.responses[0].result.approved === "alpha",
    "alpha response must route to alpha runtime",
  );
  assert(betaRuntime.responses.length === 0, "alpha response must not reach beta runtime");

  await beta.call("test/server-request", { id: 17, method: "test/approval" });
  await waitFor(
    () => beta.notifications.some((message) => message.id === 17 && message.method === "test/approval"),
    2_000,
    "beta server request",
  );
  beta.respond(17, { approved: "beta" });
  await waitFor(
    () => betaRuntime.responses.length === 1,
    2_000,
    "beta server response",
  );
  assert(
    betaRuntime.responses[0].result.approved === "beta",
    "same server-request ID must route to beta runtime",
  );

  await alpha.call("test/crash").catch(() => undefined);
  await waitFor(() => alpha.closed && broker.coordinationSnapshot().clients.length === 1, 2_000, "alpha failure isolation");
  snapshot = broker.coordinationSnapshot();
  assert(beta.closed === false, "beta client must survive alpha runtime failure");
  assert(
    snapshot.sessions.length === 1 && snapshot.sessions[0].provider === "beta",
    "alpha failure must clear only alpha sessions",
  );
  const betaList = await beta.call("shared/loaded/list", {});
  assert(
    betaList.sessions.includes("same-native-id"),
    "beta client must continue using its independent runtime after alpha failure",
  );

  beta.close();
  await waitFor(
    () => betaRuntime.closeCalls === 1,
    2_000,
    "beta runtime close after last client",
  );
  assert(alphaRuntime.closeCalls === 0, "dropping beta must not close alpha runtime");

  const registryEntries = registry.entries();
  assert(registryEntries.length === 2, "registry should retain both adapter registrations");
  assert(
    registry.adapter("alpha") !== registry.adapter("beta"),
    "providers must resolve distinct adapter instances",
  );
  assert(
    registry.runtime("alpha") !== registry.runtime("beta"),
    "providers must resolve distinct runtime instances",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        providers: snapshot.providers.map((provider) => provider.providerId),
        providerScopedSessions: 2,
        sameMethodRoutedIndependently: true,
        notificationsIsolated: true,
        serverRequestIdsIsolated: true,
        runtimeFailureIsolated: true,
        lastClientClosedOnlyOwnRuntime: true,
        runtimeDiagnostics: true,
      },
      null,
      2,
    ),
  );
  broker.stop();
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
