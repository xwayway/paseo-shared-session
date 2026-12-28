import type { PaseoApi } from "@getpaseo/client";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import { spawnSync } from "node:child_process";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  CodexDiscoveryStatus,
  DaemonStatus,
  MirroredThread,
  ProviderRuntimeDiagnostics,
  SharedSessionSnapshot,
} from "../../../shared/model";
import { SHARED_SESSION_DIAGNOSTICS_METHOD } from "../../../shared/broker-diagnostics";
import { providerRuntimeDiagnosticsSchema } from "../../../shared/model";
import {
  sharedSessionSettings,
  type SharedSessionSettings,
} from "../../../shared/settings";
import {
  connectCodexCommand,
  disconnectManagedCodex,
  inspectCodexCommandDiscoverable,
} from "./discovery";
import { CodexDaemonManager } from "./daemon";
import { CodexSocketRpcClient } from "./socket-rpc";
import {
  asNonEmptyString,
  firstErrorLine,
  parseLastJsonObject,
  runCommand,
} from "../../process-utils";
import {
  createWrapperRuntime,
  resolvePaseoExecutable,
  type WrapperRuntime,
} from "./wrapper-runtime";
import { resolveCodexExecutable } from "./environment";
import { SharedSessionBroker } from "../../broker/broker";
import {
  readBrokerState,
  removeBrokerState,
  writeBrokerState,
} from "../../broker-state";
import { UnixWebSocketClient } from "../../transport/unix-websocket";

interface DiscoveredThread {
  threadId: string;
  title: string;
  cwd: string;
  updatedAt: string;
}

interface ImportOutcome {
  status: "imported" | "already_imported" | "failed";
  agentId: string | null;
  error: string | null;
}

interface BrokerDiagnosticsResponse {
  providers: Array<{
    protocolVersion: 1;
    providerId: string;
    displayName: string;
    sharingMode: ProviderRuntimeDiagnostics["sharingMode"];
    capabilities: readonly ProviderRuntimeDiagnostics["capabilities"][number][];
  }>;
  runtimes: Array<{
    providerId: string;
    state: ProviderRuntimeDiagnostics["runtime"]["state"];
    endpoint: string | null;
    error: string | null;
  }>;
  clients: Array<{
    clientId: string;
    providerId?: string;
    adapterId?: string;
    name?: string;
    title?: string;
    version?: string;
    initialized: boolean;
    sessionKeys: readonly string[];
  }>;
  sessions: Array<{
    key: string;
    provider: string;
    nativeId: string;
    scope?: string;
  }>;
  leases: Array<{
    key: string;
    ownerId: string | null;
    subscriberIds: readonly string[];
    phase: ProviderRuntimeDiagnostics["leases"][number]["phase"];
  }>;
}

const DEFAULT_SETTINGS = sharedSessionSettings.schema.parse({});
const IMPORT_RETRY_MS = 60_000;
const MAX_IMPORTS_PER_SCAN = 20;
const MAX_DISCOVERED_THREADS = 500;
const METADATA_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";
const STANDALONE_BROKER_LABEL = "com.paseo.shared-session.broker";
const CHECKING_CODEX_DISCOVERY: CodexDiscoveryStatus = {
  state: "checking",
  ready: false,
  commandPath: null,
  targetPath: null,
  shimPath: null,
  managed: false,
  error: null,
};

async function queryBrokerDiagnostics(
  url: string,
): Promise<BrokerDiagnosticsResponse> {
  const socket = await UnixWebSocketClient.connectUrl(url, {
    connectTimeoutMs: 2_000,
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: BrokerDiagnosticsResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close(1000, "diagnostics complete");
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      finish(new Error("Timed out querying provider runtime diagnostics"));
    }, 2_500);
    socket.on("message", (text: string) => {
      let message: {
        id?: number;
        result?: BrokerDiagnosticsResponse;
        error?: { message?: string };
      };
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message.id !== 1) return;
      if (message.error) {
        finish(
          new Error(
            message.error.message ?? "Broker rejected diagnostics query",
          ),
        );
        return;
      }
      if (!message.result) {
        finish(new Error("Broker returned no diagnostics snapshot"));
        return;
      }
      finish(null, message.result);
    });
    socket.on("error", (error: Error) => finish(error));
    socket.on("close", () => {
      finish(new Error("Broker closed before returning diagnostics"));
    });
    socket.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: SHARED_SESSION_DIAGNOSTICS_METHOD,
        params: {},
      }),
    );
  });
}

function buildProviderDiagnostics(
  response: BrokerDiagnosticsResponse,
): ProviderRuntimeDiagnostics[] {
  const diagnostics = response.providers.map((provider) => {
    const runtime = response.runtimes.find(
      (entry) => entry.providerId === provider.providerId,
    );
    const sessions = response.sessions
      .filter((session) => session.provider === provider.providerId)
      .map((session) => ({
        key: session.key,
        nativeId: session.nativeId,
        scope: session.scope ?? null,
      }));
    const sessionKeys = new Set(sessions.map((session) => session.key));
    return {
      ...provider,
      capabilities: [...provider.capabilities],
      runtime: runtime
        ? {
            state: runtime.state,
            endpoint: runtime.endpoint,
            error: runtime.error,
          }
        : {
            state: "disconnected" as const,
            endpoint: null,
            error: "Broker did not report this provider runtime",
          },
      clients: response.clients
        .filter((client) => client.providerId === provider.providerId)
        .map((client) => ({
          clientId: client.clientId,
          adapterId: client.adapterId ?? null,
          name: client.name ?? null,
          title: client.title ?? null,
          version: client.version ?? null,
          initialized: client.initialized,
          sessionCount: client.sessionKeys.length,
        })),
      sessions,
      leases: response.leases
        .filter((lease) => sessionKeys.has(lease.key))
        .map((lease) => ({
          key: lease.key,
          ownerId: lease.ownerId,
          subscriberIds: [...lease.subscriberIds],
          phase: lease.phase,
        })),
    };
  });
  return providerRuntimeDiagnosticsSchema.array().parse(diagnostics);
}

function standaloneBrokerPlistPath(): string {
  return path.join(
    os.homedir(),
    "Library",
    "LaunchAgents",
    `${STANDALONE_BROKER_LABEL}.plist`,
  );
}

async function probeBrokerUrl(url: string): Promise<boolean> {
  try {
    const socket = await UnixWebSocketClient.connectUrl(url, { connectTimeoutMs: 1_000 });
    socket.close(1000, "health probe");
    return true;
  } catch {
    return false;
  }
}

function isCodexProvider(provider: string | null | undefined): boolean {
  return Boolean(provider && (provider === "codex" || provider.startsWith("codex/")));
}

function timestampToIso(raw: unknown): string {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return new Date(0).toISOString();
  const milliseconds = raw > 10_000_000_000 ? raw : raw * 1000;
  return new Date(milliseconds).toISOString();
}

function previewTitle(thread: Record<string, unknown>): string {
  const name = asNonEmptyString(thread.name);
  if (name) return name;
  const preview = asNonEmptyString(thread.preview)?.split(/\r?\n/).find((line) => line.trim());
  if (!preview) return "未命名 Codex 会话";
  return preview.length > 90 ? `${preview.slice(0, 89)}…` : preview;
}

function parseImportedAgentId(stdout: string): string | null {
  for (const candidate of [stdout.trim(), ...stdout.split(/\r?\n/).reverse()]) {
    const line = candidate.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = parseLastJsonObject(line);
      if (!parsed) continue;
      const nested = parsed.agent && typeof parsed.agent === "object"
        ? (parsed.agent as Record<string, unknown>)
        : null;
      const id =
        asNonEmptyString(parsed.id) ??
        asNonEmptyString(parsed.agentId) ??
        asNonEmptyString(parsed.Id) ??
        asNonEmptyString(nested?.id);
      if (id) return id;
    } catch {
      // Continue to the next line.
    }
  }
  return null;
}

function extractPaseoThreadId(agent: {
  provider?: string;
  persistence?: {
    provider?: string;
    sessionId?: string;
    nativeHandle?: string;
  } | null;
}): string | null {
  const persistence = agent.persistence;
  if (!persistence) return null;
  if (
    persistence.provider &&
    !isCodexProvider(persistence.provider) &&
    !isCodexProvider(agent.provider)
  ) {
    return null;
  }
  return asNonEmptyString(persistence.nativeHandle) ?? asNonEmptyString(persistence.sessionId);
}

export class SharedSessionService {
  private settings: SharedSessionSettings = { ...DEFAULT_SETTINGS };
  private settingsError: string | null = null;
  private settingsReady: () => void = () => {};
  private readonly settingsReadyPromise: Promise<void>;
  private configurationChain: Promise<void> = Promise.resolve();
  private paseo: PaseoApi | null = null;
  private codexCommand: string | null = null;
  private codexDiscovery: CodexDiscoveryStatus = CHECKING_CODEX_DISCOVERY;
  private codexDiscoveryChain: Promise<void> = Promise.resolve();
  private providerRefreshPending = false;
  private providerRefreshPromise: Promise<void> | null = null;
  private providerRefreshError: string | null = null;
  private providerDiagnostics: ProviderRuntimeDiagnostics[] = [];
  private diagnosticsError: string | null = null;
  private diagnosticsCheckedAt: string | null = null;
  private diagnosticsPromise: Promise<void> | null = null;
  private readonly daemon: CodexDaemonManager;
  private wrapper: WrapperRuntime | null = null;
  private wrapperPromise: Promise<WrapperRuntime> | null = null;
  private readonly broker = new SharedSessionBroker();
  private brokerUrl: string | null = null;
  private ownsBroker = false;
  private externalBroker = false;
  private paseoCommand: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private scanPromise: Promise<SharedSessionSnapshot> | null = null;
  private threads = new Map<string, MirroredThread>();
  private retryAfter = new Map<string, number>();
  private importing = new Set<string>();
  private lastScanAt: string | null = null;
  private lastScanError: string | null = null;
  private scanning = false;
  private disposed = false;
  private configurationVersion = 0;
  private recoveryScheduled = false;

  constructor() {
    this.settingsReadyPromise = new Promise<void>((resolve) => {
      this.settingsReady = resolve;
    });
    this.daemon = new CodexDaemonManager(() => {
      // Snapshot polling reads the newest daemon state directly.
    });
  }

  applySettings(settings: SharedSessionSettings, error: string | null = null): void {
    this.settings = { ...settings };
    this.settingsError = error;
    this.settingsReady();
    const version = ++this.configurationVersion;
    this.configurationChain = this.configurationChain
      .then(() => this.refreshConfiguration(version))
      .catch((caught: unknown) => {
        this.lastScanError = caught instanceof Error ? caught.message : String(caught);
      });
  }

  setPaseo(paseo: PaseoApi): void {
    const firstPaseo = this.paseo === null;
    this.paseo = paseo;
    if (firstPaseo) {
      this.scheduleScanSoon(150);
      void this.waitReady()
        .then(() => {
          this.flushProviderRefresh(paseo);
        })
        .catch(() => undefined);
      if (!this.recoveryScheduled) {
        this.recoveryScheduled = true;
        const timer = setTimeout(() => {
          void this.recoverErroredCodexAgents(paseo);
        }, 500);
        timer.unref?.();
      }
    }
  }

  private async recoverErroredCodexAgents(paseo: PaseoApi): Promise<void> {
    await this.waitReady().catch(() => undefined);
    if (this.disposed || this.paseo !== paseo) return;
    const result = await paseo.agents.list().catch(() => null);
    if (!result) return;
    for (const entry of result.entries) {
      const agent = entry.agent;
      if (!isCodexProvider(agent.provider) || agent.status !== "error") continue;
      if (this.disposed) return;
      await paseo.agents.ref(agent.id).reload().catch(() => null);
    }
  }

  async waitReady(): Promise<void> {
    await this.settingsReadyPromise;
    await this.configurationChain;
  }

  getSnapshot(): SharedSessionSnapshot {
    const threads = [...this.threads.values()].sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
    );
    return {
      enabled: this.settings.enabled,
      autoMirrorDesktopThreads: this.settings.autoMirrorDesktopThreads,
      daemon: this.daemon.snapshot(),
      runtimeReady: Boolean(this.wrapper?.nodePath && this.wrapper.scriptPath),
      runtimeError: this.wrapper?.error ?? null,
      codexDiscovery: this.codexDiscovery,
      providerRefreshError: this.providerRefreshError,
      providers: this.broker.coordinationSnapshot().providers.map((provider) => ({
        ...provider,
        capabilities: [...provider.capabilities],
      })),
      providerDiagnostics: this.providerDiagnostics,
      diagnosticsError: this.diagnosticsError,
      diagnosticsCheckedAt: this.diagnosticsCheckedAt,
      brokerReady: Boolean(this.brokerUrl || this.broker.getUrl()),
      brokerUrl: this.brokerUrl ?? this.broker.getUrl(),
      brokerExternal: this.externalBroker,
      connectedClients: this.broker.connectedClientCount(),
      settingsError: this.settingsError,
      lastScanAt: this.lastScanAt,
      lastScanError: this.lastScanError,
      scanning: this.scanning,
      threads,
    };
  }

  async launchWrap(): Promise<PluginLaunchWrap | null> {
    await this.waitReady();
    if (this.disposed || !this.settings.enabled) return null;
    const runtime = this.wrapper ?? (await this.ensureWrapperRuntime());
    if (!runtime.nodePath || !runtime.scriptPath) return null;

    let status: DaemonStatus;
    if (this.settings.autoStartDaemon) {
      status = await this.daemon.ensureRunning();
    } else {
      status = await this.daemon.probe();
    }
    if (!status.socketPath || status.state !== "running") return null;
    const brokerUrl = await this.ensureBroker(status.socketPath);
    if (!brokerUrl) return null;
    return [
      runtime.nodePath,
      runtime.scriptPath,
      "--broker-url",
      brokerUrl,
      "--",
    ];
  }

  async scanNow(): Promise<SharedSessionSnapshot> {
    await this.waitReady();
    if (this.disposed || !this.settings.enabled) {
      return this.getSnapshot();
    }
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.runScan().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async startDaemonNow(): Promise<SharedSessionSnapshot> {
    await this.waitReady();
    if (this.disposed) return this.getSnapshot();
    const status = await this.daemon.ensureRunning();
    if (status.state === "running") await this.ensureBroker(status.socketPath);
    if (this.settings.enabled) this.scheduleScanSoon(100);
    return this.getSnapshot();
  }

  async refreshRuntimeDiagnostics(): Promise<void> {
    if (this.disposed || this.diagnosticsPromise) {
      if (this.diagnosticsPromise) await this.diagnosticsPromise;
      return;
    }
    const url = this.brokerUrl ?? this.broker.getUrl();
    if (!url) {
      this.providerDiagnostics = [];
      this.diagnosticsError = null;
      this.diagnosticsCheckedAt = new Date().toISOString();
      return;
    }
    const operation = (async () => {
      try {
        const response =
          this.ownsBroker
            ? this.broker.coordinationSnapshot()
            : await queryBrokerDiagnostics(url);
        this.providerDiagnostics = buildProviderDiagnostics(response);
        this.diagnosticsError = null;
      } catch (caught: unknown) {
        this.diagnosticsError =
          caught instanceof Error ? caught.message : String(caught);
      } finally {
        this.diagnosticsCheckedAt = new Date().toISOString();
      }
    })();
    this.diagnosticsPromise = operation;
    try {
      await operation;
    } finally {
      if (this.diagnosticsPromise === operation) {
        this.diagnosticsPromise = null;
      }
    }
  }

  async getSnapshotWithDiagnostics(): Promise<SharedSessionSnapshot> {
    await this.waitReady();
    await this.refreshRuntimeDiagnostics();
    return this.getSnapshot();
  }

  async checkCodexDiscoveryNow(): Promise<SharedSessionSnapshot> {
    await this.waitReady();
    if (this.disposed) return this.getSnapshot();
    await this.refreshCodexDiscovery(this.configurationVersion, this.codexCommand);
    if (this.providerRefreshError) {
      this.providerRefreshPending = true;
      this.flushProviderRefresh();
    }
    return this.getSnapshot();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.timer = null;
    this.soonTimer = null;
    this.paseo = null;
    this.providerRefreshPending = false;
    if (this.ownsBroker) {
      this.broker.stop();
      void removeBrokerState(this.brokerUrl);
    }
  }

  private async refreshConfiguration(version: number): Promise<void> {
    if (this.disposed || version !== this.configurationVersion) return;
    const [codexCommand, paseoCommand] = await Promise.all([
      resolveCodexExecutable(this.settings.codexCommand),
      resolvePaseoExecutable(this.settings.paseoCommand),
    ]);
    if (this.disposed || version !== this.configurationVersion) return;
    this.codexCommand = codexCommand;
    this.daemon.setCommand(codexCommand);
    this.paseoCommand = paseoCommand;

    await this.refreshCodexDiscovery(version, codexCommand);
    if (this.disposed || version !== this.configurationVersion) return;
    await this.ensureWrapperRuntime();
    if (!this.settings.enabled) {
      this.stopTimers();
      if (this.ownsBroker) {
        this.broker.deactivate();
        await removeBrokerState(this.brokerUrl);
        this.brokerUrl = null;
        this.ownsBroker = false;
      }
      await this.daemon.probe();
      return;
    }

    this.restartTimer();
    if (this.settings.autoStartDaemon) {
      const status = await this.daemon.ensureRunning();
      if (status.state === "running") await this.ensureBroker(status.socketPath);
    } else {
      const status = await this.daemon.probe();
      if (status.state === "running") await this.ensureBroker(status.socketPath);
    }
    this.scheduleScanSoon(200);
  }

  private refreshCodexDiscovery(
    version: number,
    targetPath: string | null,
  ): Promise<void> {
    const run = this.codexDiscoveryChain
      .catch(() => undefined)
      .then(() => this.reconcileCodexDiscovery(version, targetPath));
    this.codexDiscoveryChain = run.catch((caught: unknown) => {
      if (this.disposed || version !== this.configurationVersion) return;
      this.codexDiscovery = {
        state: "unavailable",
        ready: false,
        commandPath: null,
        targetPath,
        shimPath: null,
        managed: false,
        error: `检查 Codex CLI 可发现性失败：${
          caught instanceof Error ? caught.message : String(caught)
        }`,
      };
    });
    return this.codexDiscoveryChain;
  }

  private async reconcileCodexDiscovery(
    version: number,
    targetPath: string | null,
  ): Promise<void> {
    if (this.disposed || version !== this.configurationVersion) return;
    let status = await inspectCodexCommandDiscoverable(targetPath);
    if (this.disposed || version !== this.configurationVersion) return;
    let changed = false;

    if (
      this.settings.codexDesktopConnection === "enabled" &&
      status.state === "needs-consent"
    ) {
      try {
        const previousReady = status.ready;
        status = await connectCodexCommand(targetPath);
        changed = !previousReady && status.ready;
      } catch (caught: unknown) {
        status = {
          ...status,
          error: `创建 Codex CLI 链接失败：${
            caught instanceof Error ? caught.message : String(caught)
          }`,
        };
      }
    }

    if (this.settings.codexDesktopConnection === "skipped") {
      const removed = await disconnectManagedCodex();
      if (removed) {
        changed = true;
        status = await inspectCodexCommandDiscoverable(targetPath);
      }
    }

    if (this.disposed || version !== this.configurationVersion) return;
    this.codexDiscovery = status;
    if (changed) {
      this.providerRefreshPending = true;
      this.flushProviderRefresh();
    }
  }

  private flushProviderRefresh(paseo: PaseoApi | null = this.paseo): void {
    if (
      this.disposed ||
      !paseo ||
      !this.providerRefreshPending ||
      this.providerRefreshPromise
    ) {
      return;
    }
    this.providerRefreshPending = false;
    const operation = paseo.providers
      .refresh()
      .then(() => {
        this.providerRefreshError = null;
      })
      .catch((caught: unknown) => {
        this.providerRefreshError = `Paseo 刷新 Codex provider 失败：${
          caught instanceof Error ? caught.message : String(caught)
        }`;
      })
      .finally(() => {
        if (this.providerRefreshPromise === operation) {
          this.providerRefreshPromise = null;
        }
        if (this.providerRefreshPending) this.flushProviderRefresh();
      });
    this.providerRefreshPromise = operation;
  }

  private async ensureWrapperRuntime(): Promise<WrapperRuntime> {
    if (this.wrapper) return this.wrapper;
    if (!this.wrapperPromise) {
      this.wrapperPromise = createWrapperRuntime()
        .catch((error: unknown): WrapperRuntime => ({
          nodePath: null,
          scriptPath: null,
          error: error instanceof Error ? error.message : String(error),
        }))
        .then((runtime) => {
          this.wrapper = runtime;
          return runtime;
        });
    }
    return this.wrapperPromise;
  }

  private async ensureBroker(socketPath: string): Promise<string | null> {
    if (this.ownsBroker && this.brokerUrl && this.broker.getUrl()) {
      return this.brokerUrl;
    }
    const externalUrl = await this.ensureStandaloneBroker();
    if (externalUrl) {
      this.brokerUrl = externalUrl;
      this.ownsBroker = false;
      this.externalBroker = true;
      return externalUrl;
    }
    const url = await this.broker.ensureStarted(socketPath);
    if (this.brokerUrl !== url) {
      this.brokerUrl = url;
      await writeBrokerState(url, "embedded");
    }
    this.ownsBroker = true;
    this.externalBroker = false;
    return url;
  }

  private async ensureStandaloneBroker(): Promise<string | null> {
    const existing = await readBrokerState();
    if (
      existing?.mode === "standalone" &&
      (await probeBrokerUrl(existing.url))
    ) {
      return existing.url;
    }
    if (process.platform !== "darwin") return null;
    try {
      await access(standaloneBrokerPlistPath());
    } catch {
      return null;
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    spawnSync("/bin/launchctl", [
      "kickstart",
      "-k",
      `gui/${uid}/${STANDALONE_BROKER_LABEL}`,
    ]);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const state = await readBrokerState();
      if (state?.mode === "standalone" && (await probeBrokerUrl(state.url))) {
        return state.url;
      }
    }
    return null;
  }

  private restartTimer(): void {
    if (this.timer) clearInterval(this.timer);
    const interval = Math.max(5, this.settings.scanIntervalSeconds) * 1000;
    this.timer = setInterval(() => {
      void this.scanNow().catch((error: unknown) => {
        this.lastScanError = error instanceof Error ? error.message : String(error);
      });
    }, interval);
    this.timer.unref?.();
  }

  private stopTimers(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.timer = null;
    this.soonTimer = null;
  }

  private scheduleScanSoon(delayMs: number): void {
    if (this.disposed || !this.settings.enabled) return;
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.scanNow().catch((error: unknown) => {
        this.lastScanError = error instanceof Error ? error.message : String(error);
      });
    }, delayMs);
    this.soonTimer.unref?.();
  }

  private async runScan(): Promise<SharedSessionSnapshot> {
    this.scanning = true;
    this.lastScanError = null;
    try {
      const status = this.settings.autoStartDaemon
        ? await this.daemon.ensureRunning()
        : await this.daemon.probe();
      if (status.state !== "running") {
        this.lastScanError = status.error ?? "Codex shared daemon 尚未运行。";
        return this.getSnapshot();
      }
      const discovered = await this.discoverThreads(status.socketPath);
      const known = await this.getKnownPaseoThreads();
      let importsLeft = MAX_IMPORTS_PER_SCAN;

      for (const item of discovered) {
        const existing = this.threads.get(item.threadId);
        const knownAgentId = known.get(item.threadId) ?? existing?.agentId ?? null;
        if (knownAgentId || existing?.state === "mirrored") {
          this.threads.set(item.threadId, {
            ...item,
            state: "mirrored",
            agentId: knownAgentId,
            error: null,
          });
          continue;
        }
        if (!this.settings.autoMirrorDesktopThreads) {
          this.threads.set(item.threadId, {
            ...item,
            state: "unmirrored",
            agentId: null,
            error: null,
          });
          continue;
        }
        const retryAt = this.retryAfter.get(item.threadId) ?? 0;
        if (existing?.state === "failed" && retryAt > Date.now()) {
          this.threads.set(item.threadId, { ...item, state: "failed", agentId: null, error: existing.error });
          continue;
        }
        if (importsLeft <= 0 || this.importing.has(item.threadId)) {
          this.threads.set(item.threadId, {
            ...item,
            state: existing?.state === "importing" ? "importing" : "unmirrored",
            agentId: null,
            error: existing?.error ?? null,
          });
          continue;
        }

        importsLeft -= 1;
        this.importing.add(item.threadId);
        this.threads.set(item.threadId, {
          ...item,
          state: "importing",
          agentId: null,
          error: null,
        });
        try {
          const outcome = await this.importThread(item);
          if (outcome.status === "failed") {
            if (/no rollout found/i.test(outcome.error ?? "")) {
              this.retryAfter.set(item.threadId, Date.now() + 10_000);
              this.threads.set(item.threadId, {
                ...item,
                state: "unmirrored",
                agentId: null,
                error: null,
              });
            } else {
              this.retryAfter.set(item.threadId, Date.now() + IMPORT_RETRY_MS);
              this.threads.set(item.threadId, {
                ...item,
                state: "failed",
                agentId: null,
                error: outcome.error,
              });
            }
          } else {
            this.retryAfter.delete(item.threadId);
            this.threads.set(item.threadId, {
              ...item,
              state: "mirrored",
              agentId: outcome.agentId,
              error: null,
            });
            if (outcome.agentId) known.set(item.threadId, outcome.agentId);
          }
        } finally {
          this.importing.delete(item.threadId);
        }
      }

      const currentIds = new Set(discovered.map((item) => item.threadId));
      for (const threadId of this.threads.keys()) {
        if (!currentIds.has(threadId)) this.threads.delete(threadId);
      }
      this.lastScanAt = new Date().toISOString();
    } catch (error) {
      this.lastScanAt = new Date().toISOString();
      this.lastScanError = error instanceof Error ? error.message : String(error);
    } finally {
      this.scanning = false;
    }
    return this.getSnapshot();
  }

  private async discoverThreads(socketPath: string): Promise<DiscoveredThread[]> {
    const client = await CodexSocketRpcClient.connect(socketPath, {
      timeoutMs: 7_000,
      clientName: "paseo-shared-session-discovery",
    });
    try {
      const threads: DiscoveredThread[] = [];
      let cursor: string | null = null;
      do {
        const result = await client.rpc("thread/list", {
          limit: 100,
          cursor,
          sortKey: "updated_at",
          sortDirection: "desc",
        });
        if (!result || typeof result !== "object" || Array.isArray(result)) break;
        const payload = result as { data?: unknown[]; nextCursor?: unknown };
        for (const raw of payload.data ?? []) {
          if (threads.length >= MAX_DISCOVERED_THREADS) break;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const thread = raw as Record<string, unknown>;
          if (thread.ephemeral === true) continue;
          if (asNonEmptyString(thread.parentThreadId)) continue;
          const preview = asNonEmptyString(thread.preview);
          if (preview?.startsWith(METADATA_PROMPT_PREFIX)) continue;
          const threadId = asNonEmptyString(thread.id ?? thread.sessionId);
          const cwd = asNonEmptyString(thread.cwd);
          if (!threadId || !cwd) continue;
          threads.push({
            threadId,
            title: previewTitle(thread),
            cwd,
            updatedAt: timestampToIso(thread.updatedAt ?? thread.createdAt),
          });
        }
        cursor =
          threads.length < MAX_DISCOVERED_THREADS
            ? asNonEmptyString(payload.nextCursor)
            : null;
      } while (cursor);
      return threads;
    } finally {
      client.close();
    }
  }

  private async getKnownPaseoThreads(): Promise<Map<string, string>> {
    const known = new Map<string, string>();
    if (!this.paseo) return known;
    const result = await this.paseo.agents.list().catch(() => null);
    if (!result) return known;
    for (const entry of result.entries) {
      const agent = entry.agent;
      if (!isCodexProvider(agent.provider)) continue;
      const threadId = extractPaseoThreadId(agent);
      if (threadId) known.set(threadId, agent.id);
    }
    return known;
  }

  private async importThread(thread: DiscoveredThread): Promise<ImportOutcome> {
    if (!this.paseoCommand) {
      return {
        status: "failed",
        agentId: null,
        error: "找不到 Paseo CLI，无法把原生线程关联到 Paseo。",
      };
    }
    const result = await runCommand(
      this.paseoCommand,
      [
        "agent",
        "import",
        "--provider",
        "codex",
        "--cwd",
        path.resolve(thread.cwd),
        "--json",
        "--",
        thread.threadId,
      ],
      { env: process.env, timeoutMs: 60_000 },
    );
    const combined = `${result.stderr}\n${result.stdout}`;
    if (/already imported/i.test(combined)) {
      return { status: "already_imported", agentId: null, error: null };
    }
    if (!result.timedOut && result.code === 0) {
      return {
        status: "imported",
        agentId: parseImportedAgentId(result.stdout),
        error: null,
      };
    }
    return {
      status: "failed",
      agentId: null,
      error: result.timedOut
        ? "导入 Paseo 超时。"
        : firstErrorLine(result, "Paseo 拒绝导入这个 Codex 线程。"),
    };
  }
}
