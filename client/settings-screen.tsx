import {
  defineTranslations,
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { SharedSessionSnapshot } from "../shared/model";
import {
  checkCodexDiscoveryRpc,
  getSnapshotRpc,
  scanNowRpc,
  startDaemonRpc,
} from "../shared/rpc";
import { sharedSessionSettings } from "../shared/settings";

const LOCALE_MESSAGES = defineTranslations({
  resources: {
    en: { localeProbe: "English" },
    "zh-CN": { localeProbe: "简体中文" },
  },
});

type LocalizedLabel = readonly [english: string, chinese: string];

function labelFor(label: LocalizedLabel, english: boolean): string {
  return english ? label[0] : label[1];
}

const STATE_LABELS: Record<string, LocalizedLabel> = {
  unknown: ["Unknown", "未知"],
  stopped: ["Stopped", "未运行"],
  starting: ["Starting", "启动中"],
  running: ["Running", "运行中"],
  error: ["Error", "异常"],
} as const;

const THREAD_LABELS: Record<string, LocalizedLabel> = {
  unmirrored: ["Pending", "待关联"],
  importing: ["Linking", "关联中"],
  mirrored: ["Linked", "已关联"],
  failed: ["Link failed", "关联失败"],
} as const;

const SHARING_MODE_LABELS: Record<string, LocalizedLabel> = {
  "live-shared": ["Live shared", "实时共享"],
  "controlled-handoff": ["Controlled handoff", "受控交接"],
  "external-resume-only": ["Resume only", "仅恢复原生会话"],
  "mirror-only": ["Mirror only", "仅镜像"],
} as const;

const RUNTIME_STATE_LABELS: Record<string, LocalizedLabel> = {
  disconnected: ["Disconnected", "未连接"],
  connecting: ["Connecting", "连接中"],
  initializing: ["Initializing", "初始化中"],
  connected: ["Connected", "已连接"],
  closed: ["Closed", "已关闭"],
} as const;

const LEASE_PHASE_LABELS: Record<string, LocalizedLabel> = {
  held: ["Held", "持有中"],
  releasing: ["Releasing", "释放中"],
} as const;

const DISCOVERED_THREAD_PAGE_SIZE = 10;
const RUNTIME_CLIENT_PAGE_SIZE = 6;
const RUNTIME_SESSION_PAGE_SIZE = 6;

interface PageResult<Item> {
  items: Item[];
  page: number;
  pageCount: number;
  total: number;
  start: number;
  end: number;
}

function paginate<Item>(
  items: readonly Item[],
  requestedPage: number,
  pageSize: number,
): PageResult<Item> {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(Math.max(0, requestedPage), pageCount - 1);
  const startIndex = page * pageSize;
  const endIndex = Math.min(items.length, startIndex + pageSize);
  return {
    items: items.slice(startIndex, endIndex),
    page,
    pageCount,
    total: items.length,
    start: items.length === 0 ? 0 : startIndex + 1,
    end: endIndex,
  };
}

function formatTime(
  value: string | null,
  locale: string,
  english: boolean,
): string {
  if (!value) return english ? "Not checked" : "尚未检查";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function displayPath(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

export function SharedSessionSettingsScreen({ theme }: PluginSurfaceProps) {
  const { locale } = useTranslation(LOCALE_MESSAGES);
  const english = !locale.toLowerCase().startsWith("zh");
  const L = (englishText: string, chineseText: string) =>
    english ? englishText : chineseText;
  const time = (value: string | null) => formatTime(value, locale, english);
  const settings = useSettings(sharedSessionSettings);
  const getSnapshot = useRpc(getSnapshotRpc);
  const scanNow = useRpc(scanNowRpc);
  const startDaemon = useRpc(startDaemonRpc);
  const checkCodexDiscovery = useRpc(checkCodexDiscoveryRpc);
  const [snapshot, setSnapshot] = useState<SharedSessionSnapshot | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [threadPage, setThreadPage] = useState(0);
  const [providerClientPages, setProviderClientPages] = useState<
    Record<string, number>
  >({});
  const [providerSessionPages, setProviderSessionPages] = useState<
    Record<string, number>
  >({});
  const [busyAction, setBusyAction] = useState<"scan" | "daemon" | "codex" | null>(
    null,
  );

  const loadSnapshot = useCallback(async () => {
    try {
      const next = await getSnapshot({});
      setSnapshot(next);
      setActionError(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, [getSnapshot]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (!active) return;
      try {
        const next = await getSnapshot({});
        if (active) {
          setSnapshot(next);
          setActionError(null);
        }
      } catch (error) {
        if (active) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 4_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [getSnapshot]);

  const styles = useMemo(
    () => ({
      container: { gap: 16 },
      notice: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
      error: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        lineHeight: 19,
      },
      warning: {
        color: theme.colors.statusWarning,
        fontSize: 13,
        lineHeight: 19,
      },
      status: {
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
      },
    }),
    [theme],
  );

  if (settings.status === "loading") {
    return (
      <View style={styles.container}>
        <Text style={styles.notice}>
          {L(
            "Loading shared session settings...",
            "正在读取共享会话设置…",
          )}
        </Text>
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View style={styles.container}>
        <SettingsSection title={L("Shared Sessions", "共享会话")}>
          <SettingsCard>
            <SettingsRow
              label={L("Settings unavailable", "设置不可用")}
              error={settings.error}
            />
            <SettingsAction
              label={L("Restore default settings", "恢复默认设置")}
              hint={L(
                "Re-enable the shared daemon and automatic thread association.",
                "重新启用共享 daemon，并恢复自动关联已有线程。",
              )}
              actionLabel={L("Restore", "恢复")}
              onPress={() => {
                void settings.reset();
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  const values = settings.values;
  const update = <Key extends keyof typeof values>(key: Key, value: (typeof values)[Key]) => {
    void settings.save({ ...values, [key]: value }, settings.revision);
  };
  const updateCodexDesktopConnection = (
    value: typeof values.codexDesktopConnection,
  ) => {
    void settings.save(
      { ...values, codexDesktopConnection: value },
      settings.revision,
    );
  };
  const runAction = async (kind: "scan" | "daemon" | "codex") => {
    setBusyAction(kind);
    setActionError(null);
    try {
      const next =
        kind === "scan"
          ? await scanNow({})
          : kind === "daemon"
            ? await startDaemon({})
            : await checkCodexDiscovery({});
      setSnapshot(next);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyAction(null);
    }
  };
  const daemon = snapshot?.daemon;
  const daemonTone =
    daemon?.state === "error"
      ? styles.error
      : daemon?.state === "running"
        ? styles.status
        : styles.warning;
  const daemonLabel = daemon
    ? labelFor(STATE_LABELS[daemon.state]!, english)
    : L("Checking", "正在检查");
  const discovery = snapshot?.codexDiscovery;
  const codexCheckAction = (
    <SettingsAction
      label={L(
        "Recheck Codex CLI discoverability",
        "重新检查 Codex CLI 可发现性",
      )}
      hint={L(
        "Only checks PATH and link state. It never overwrites user files or links owned by other programs.",
        "只重新检查 PATH 和链接状态；不会覆盖用户文件或其他程序的链接。",
      )}
      actionLabel={
        busyAction === "codex"
          ? L("Checking...", "检查中…")
          : L("Recheck", "重新检查")
      }
      disabled={busyAction !== null}
      onPress={() => {
        void runAction("codex");
      }}
    />
  );
  const updateProviderPage = (
    setter: typeof setProviderClientPages,
    providerId: string,
    page: number,
  ) => {
    setter((current) => ({ ...current, [providerId]: Math.max(0, page) }));
  };
  const threadPager = paginate(
    snapshot?.threads ?? [],
    threadPage,
    DISCOVERED_THREAD_PAGE_SIZE,
  );

  return (
    <View style={styles.container}>
      <SettingsSection
        title={L("Codex Desktop discovery", "Codex Desktop 发现")}
      >
        <SettingsCard>
          {!discovery ? (
            <SettingsRow
              label={L("Checking Codex CLI", "正在检查 Codex CLI")}
              hint={L(
                "The plugin is checking whether Paseo can discover Codex through PATH.",
                "插件正在确认 Paseo 是否能从 PATH 发现 Codex。",
              )}
            />
          ) : null}

          {discovery?.state === "ready" ? (
            <>
              <SettingsRow
                label={L(
                  "Codex CLI is discoverable by Paseo",
                  "Codex CLI 已被 Paseo 发现",
                )}
                hint={
                  discovery.managed
                    ? L(
                        `${displayPath(discovery.commandPath)} · managed by this plugin`,
                        `${displayPath(discovery.commandPath)} · 由本插件维护`,
                      )
                    : L(
                        `${displayPath(discovery.commandPath)} · using the existing command without changing it`,
                        `${displayPath(discovery.commandPath)} · 使用现有命令，插件不会改动它`,
                      )
                }
                error={discovery.error ?? snapshot?.providerRefreshError ?? undefined}
              />
              {discovery.managed ? (
                <SettingsAction
                  label={L(
                    "Disconnect plugin-managed discovery",
                    "断开插件管理的自动发现",
                  )}
                  hint={L(
                    `Only removes the link created by this plugin at ${displayPath(discovery.shimPath) || "the link"}. Codex Desktop, Paseo, and existing sessions are not deleted.`,
                    `只删除本插件创建的 ${displayPath(discovery.shimPath) || "符号链接"}；不会删除 Codex Desktop、Paseo 或已有会话。`,
                  )}
                  actionLabel={
                    settings.saving
                      ? L("Saving...", "保存中…")
                      : L("Disconnect", "断开")
                  }
                  disabled={settings.saving}
                  onPress={() => {
                    updateCodexDesktopConnection("skipped");
                  }}
                />
              ) : null}
              {snapshot?.providerRefreshError ? codexCheckAction : null}
            </>
          ) : null}

          {discovery?.state === "needs-consent" && values.codexDesktopConnection === "ask" ? (
            <>
              <SettingsRow
                label={L(
                  "Codex Desktop CLI found",
                  "发现 Codex Desktop 内置 CLI",
                )}
                hint={L(
                  `Paseo only resolves codex through PATH. If you allow the connection, this plugin will create ${displayPath(discovery.shimPath) || "~/.local/bin/codex"} -> ${displayPath(discovery.targetPath)}.`,
                  `Paseo 只按 PATH 查找 codex。允许连接后，本插件会创建 ${displayPath(discovery.shimPath) || "~/.local/bin/codex"} → ${displayPath(discovery.targetPath)}。`,
                )}
              />
              <SettingsAction
                label={L(
                  "Allow connection to Codex Desktop",
                  "允许连接 Codex Desktop",
                )}
                hint={L(
                  "The symbolic link affects only the current user. Paseo provider discovery is refreshed after it is created.",
                  "符号链接只影响当前用户；创建后会刷新 Paseo 的 provider 发现。",
                )}
                actionLabel={
                  settings.saving
                    ? L("Saving...", "保存中…")
                    : L("Allow and connect", "允许并连接")
                }
                disabled={settings.saving}
                onPress={() => {
                  updateCodexDesktopConnection("enabled");
                }}
              />
              <SettingsAction
                label={L("Not now", "暂不连接")}
                hint={L(
                  "Remember this choice and do not create the link automatically. You can still enable it from this page later.",
                  "记住这次选择，之后不会自动创建链接；仍可从本页手动开启。",
                )}
                actionLabel={L("Not now", "暂不连接")}
                disabled={settings.saving}
                onPress={() => {
                  updateCodexDesktopConnection("skipped");
                }}
              />
            </>
          ) : null}

          {discovery?.state === "needs-consent" && values.codexDesktopConnection === "skipped" ? (
            <>
              <SettingsRow
                label={L(
                  "Automatic connection skipped",
                  "已跳过自动连接",
                )}
                hint={L(
                  `Paseo still cannot discover Codex CLI. Connect ${discovery.targetPath ?? "Codex Desktop CLI"} when needed.`,
                  `Paseo 当前仍无法发现 Codex CLI。需要时可连接 ${discovery.targetPath ?? "Codex Desktop CLI"}。`,
                )}
                error={discovery.error ?? undefined}
              />
              <SettingsAction
                label={L(
                  "Connect Codex Desktop",
                  "连接 Codex Desktop",
                )}
                hint={L(
                  `Create the plugin-managed symbolic link at ${displayPath(discovery.shimPath) || "~/.local/bin/codex"}.`,
                  `创建插件管理的 ${displayPath(discovery.shimPath) || "~/.local/bin/codex"} 符号链接。`,
                )}
                actionLabel={
                  settings.saving
                    ? L("Saving...", "保存中…")
                    : L("Connect", "连接")
                }
                disabled={settings.saving}
                onPress={() => {
                  updateCodexDesktopConnection("enabled");
                }}
              />
            </>
          ) : null}

          {discovery?.state === "needs-consent" && values.codexDesktopConnection === "enabled" ? (
            <>
              <SettingsRow
                label={L(
                  "Connection approved, but the link is not ready",
                  "已授权连接，但符号链接尚未就绪",
                )}
                hint={L(
                  `Target ${displayPath(discovery.targetPath)} · link ${displayPath(discovery.shimPath)}`,
                  `目标 ${displayPath(discovery.targetPath)} · 链接 ${displayPath(discovery.shimPath)}`,
                )}
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {discovery?.state === "checking" ? (
            <SettingsRow
              label={L("Checking Codex CLI", "正在检查 Codex CLI")}
              hint={L(
                "Checks the current PATH, ~/.local/bin, and ~/bin without changing the environment.",
                "检查当前 PATH 与 ~/.local/bin、~/bin；此时不会修改环境。",
              )}
            />
          ) : null}

          {discovery?.state === "needs-path" ? (
            <>
              <SettingsRow
                label={L(
                  "Paseo cannot see a user-level bin directory in PATH",
                  "Paseo 当前 PATH 看不到用户级 bin 目录",
                )}
                hint={L(
                  `Found executable ${displayPath(discovery.targetPath)}, but ~/.local/bin or ~/bin must be added to Paseo's PATH first. The plugin will not report a false success.`,
                  `可执行文件 ${displayPath(discovery.targetPath)} 已找到，但需要先把 ~/.local/bin 或 ~/bin 加入 Paseo 的 PATH，插件不会假装连接成功。`,
                )}
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {discovery?.state === "conflict" ? (
            <>
              <SettingsRow
                label={L(
                  "Codex command path conflict",
                  "Codex 命令路径存在冲突",
                )}
                hint={L(
                  "The plugin will not overwrite a regular file, another program's link, or a plugin link retargeted by the user. Review the path first.",
                  "插件不会覆盖普通文件、其他程序的链接，或用户重新指向的插件链接。请先自行确认该路径。",
                )}
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {discovery?.state === "unavailable" ? (
            <>
              <SettingsRow
                label={L(
                  "No usable Codex CLI found",
                  "找不到可用的 Codex CLI",
                )}
                hint={L(
                  "Install Codex Desktop or set a valid codexCommand in the plugin settings.",
                  "请确认已安装 Codex Desktop，或在插件设置中配置有效的 codexCommand。",
                )}
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {snapshot?.providerRefreshError && discovery?.state === "ready"
            ? null
            : snapshot?.providerRefreshError ? (
                <SettingsRow
                  label={L(
                    "Failed to refresh Paseo providers",
                    "Paseo provider 刷新失败",
                  )}
                  error={snapshot.providerRefreshError}
                />
              ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={L("Shared Codex sessions", "共享 Codex 会话")}
      >
        <SettingsCard>
          <SettingsSwitch
            label={L("Enable shared sessions", "启用共享会话")}
            hint={L(
              "Connects Paseo Codex sessions to the same local Codex shared daemon without enabling Remote Control projection.",
              "让 Paseo 的 Codex 会话连接本机同一个 Codex shared daemon；不会启用 Remote Control 投影。",
            )}
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(next) => update("enabled", next)}
          />
          <SettingsSwitch
            label={L(
              "Link existing Codex threads automatically",
              "自动关联已有 Codex 线程",
            )}
            hint={L(
              "Associates unlinked threads from the shared daemon with Paseo by their native thread ID without copying the conversation.",
              "发现 shared daemon 中由 Codex Desktop、CLI 运行时或其他客户端创建、尚未关联 Paseo 的线程后，按原 thread ID 关联，不复制对话。",
            )}
            value={values.autoMirrorDesktopThreads}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => update("autoMirrorDesktopThreads", next)}
          />
          <SettingsSwitch
            label={L(
              "Start the shared daemon automatically",
              "自动启动共享 daemon",
            )}
            hint={L(
              "Starts the local daemon idempotently only when it is stopped. Closing or leaving a Paseo session never stops it.",
              "仅在本机 daemon 尚未运行时执行幂等启动；关闭或离开 Paseo 会话都不会停止 daemon。",
            )}
            value={values.autoStartDaemon}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => update("autoStartDaemon", next)}
          />
          {settings.saveError ? (
            <SettingsRow
              label={L("Failed to save settings", "保存设置失败")}
              error={settings.saveError}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={L("Shared runtime status", "共享运行状态")}
      >
        <SettingsCard>
          <SettingsRow
            label="Codex shared daemon"
            hint={`${daemonLabel} · ${displayPath(daemon?.socketPath) || L("waiting to detect the socket", "等待自动检测 socket")}`}
            error={daemon?.error ?? undefined}
          />
          <Text style={daemonTone}>
            {daemon?.checkedAt
              ? L(
                  `Status checked at ${time(daemon.checkedAt)}`,
                  `状态检查于 ${time(daemon.checkedAt)}`,
                )
              : L("Checking daemon...", "正在检查 daemon…")}
          </Text>
          <SettingsAction
            label={L(
              "Ensure the shared daemon is running",
              "确保共享 daemon 正在运行",
            )}
            hint={L(
              "Does not restart an existing daemon or interrupt a running Codex session.",
              "不会重启已有 daemon，也不会中断当前运行的 Codex 会话。",
            )}
            actionLabel={
              busyAction === "daemon"
                ? L("Starting...", "启动中…")
                : L("Start", "启动")
            }
            disabled={busyAction !== null}
            onPress={() => {
              void runAction("daemon");
            }}
          />
          <SettingsRow
            label={L(
              "Multi-client writer broker",
              "多客户端 writer broker",
            )}
            hint={
              snapshot?.brokerReady
                ? snapshot.brokerExternal
                  ? L(
                      "Coordinating a single writer · running as a macOS background service",
                      "单 writer 协调中 · 由 macOS 后台服务常驻",
                    )
                  : L(
                      `Coordinating a single writer · ${snapshot.connectedClients} clients`,
                      `单 writer 协调中 · 当前 ${snapshot.connectedClients} 个客户端`,
                    )
                : L("Not started", "尚未启动")
            }
            error={snapshot?.runtimeError ?? undefined}
          />
          <SettingsRow
            label={L(
              "Discovery and association",
              "自动发现与关联",
            )}
            hint={
              snapshot
                ? L(
                    `Last scan ${time(snapshot.lastScanAt)} · ${snapshot.threads.length} threads found`,
                    `上次扫描 ${time(snapshot.lastScanAt)} · 发现 ${snapshot.threads.length} 个线程`,
                  )
                : L("Loading scan status", "正在读取扫描状态")
            }
            error={snapshot?.lastScanError ?? undefined}
          />
          <SettingsAction
            label={L(
              "Discover and link Codex threads now",
              "立即发现并关联 Codex 线程",
            )}
            hint={L(
              "Only links threads whose working directories still exist in the same shared daemon. Failed threads are retried later.",
              "只关联同一 shared daemon 中仍然存在的工作目录；失败的线程会在稍后重试。",
            )}
            actionLabel={
              busyAction === "scan" || snapshot?.scanning
                ? L("Scanning...", "扫描中…")
                : L("Scan now", "立即扫描")
            }
            disabled={busyAction !== null || !values.enabled}
            onPress={() => {
              void runAction("scan");
            }}
          />
          {snapshot?.settingsError || actionError ? (
            <Text style={styles.error}>{snapshot?.settingsError ?? actionError}</Text>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={L("Provider runtime diagnostics", "Provider Runtime 诊断")}
      >
        {snapshot?.diagnosticsError ? (
          <SettingsCard>
            <SettingsRow
              label={L(
                "Runtime diagnostics query failed",
                "Runtime 诊断查询失败",
              )}
              error={snapshot.diagnosticsError}
            />
          </SettingsCard>
        ) : null}
        {snapshot && snapshot.providerDiagnostics.length > 0 ? (
          snapshot.providerDiagnostics.map((provider) => {
            const clientPager = paginate(
              provider.clients,
              providerClientPages[provider.providerId] ?? 0,
              RUNTIME_CLIENT_PAGE_SIZE,
            );
            const sessionPager = paginate(
              provider.sessions,
              providerSessionPages[provider.providerId] ?? 0,
              RUNTIME_SESSION_PAGE_SIZE,
            );
            const leasesByKey = new Map(
              provider.leases.map((lease) => [lease.key, lease]),
            );
            const initializedClients = provider.clients.filter(
              (client) => client.initialized,
            ).length;
            return (
              <SettingsCard key={provider.providerId}>
                <SettingsRow
                  label={`${provider.displayName} runtime`}
                  hint={`${labelFor(RUNTIME_STATE_LABELS[provider.runtime.state]!, english)} · ${displayPath(provider.runtime.endpoint) || L("no endpoint configured", "未配置 endpoint")}`}
                  error={provider.runtime.error ?? undefined}
                />
                <SettingsRow
                  label={`Capability Manifest v${provider.protocolVersion}`}
                  hint={L(
                    `${labelFor(SHARING_MODE_LABELS[provider.sharingMode]!, english)} · ${provider.capabilities.length} capabilities`,
                    `${labelFor(SHARING_MODE_LABELS[provider.sharingMode]!, false)} · ${provider.capabilities.length} 项能力`,
                  )}
                />
                <SettingsRow
                  label={L(
                    `Clients · ${provider.clients.length}`,
                    `客户端 · ${provider.clients.length}`,
                  )}
                  hint={L(
                    `${initializedClients} initialized · ${provider.clients.length - initializedClients} uninitialized`,
                    `${initializedClients} 个已初始化 · ${provider.clients.length - initializedClients} 个未初始化`,
                  )}
                />
                {clientPager.total === 0 ? (
                  <SettingsRow
                    label={L("No clients", "暂无客户端")}
                    hint={L(
                      "Paseo, Desktop, or CLI clients appear here after connecting to this runtime.",
                      "Paseo、Desktop 或 CLI 客户端连接到该 runtime 后会出现在这里。",
                    )}
                  />
                ) : (
                  clientPager.items.map((client) => (
                    <SettingsRow
                      key={client.clientId}
                      label={
                        client.title ??
                        client.name ??
                        client.adapterId ??
                        client.clientId
                      }
                      hint={L(
                        `${client.initialized ? "initialized" : "uninitialized"} · ${client.adapterId ?? "unknown adapter"}${client.version ? ` · v${client.version}` : ""} · ${client.sessionCount} attached sessions · ${client.clientId}`,
                        `${client.initialized ? "已初始化" : "未初始化"} · ${client.adapterId ?? "未知 adapter"}${client.version ? ` · v${client.version}` : ""} · ${client.sessionCount} 个附着会话 · ${client.clientId}`,
                      )}
                    />
                  ))
                )}
                {clientPager.pageCount > 1 ? (
                  <>
                    <SettingsAction
                      label={L(
                        `Clients · page ${clientPager.page + 1} of ${clientPager.pageCount}`,
                        `客户端列表 · 第 ${clientPager.page + 1} / ${clientPager.pageCount} 页`,
                      )}
                      hint={L(
                        `Showing ${clientPager.start}-${clientPager.end} of ${clientPager.total} clients`,
                        `显示 ${clientPager.start}-${clientPager.end}，共 ${clientPager.total} 个客户端`,
                      )}
                      actionLabel={L("Next", "下一页")}
                      disabled={clientPager.page >= clientPager.pageCount - 1}
                      onPress={() => {
                        updateProviderPage(
                          setProviderClientPages,
                          provider.providerId,
                          clientPager.page + 1,
                        );
                      }}
                    />
                    {clientPager.page > 0 ? (
                      <SettingsAction
                        label={L(
                          "Previous page of clients",
                          "返回上一页客户端",
                        )}
                        hint={L(
                          `Return to client page ${clientPager.page}`,
                          `回到客户端第 ${clientPager.page} 页`,
                        )}
                        actionLabel={L("Previous", "上一页")}
                        onPress={() => {
                          updateProviderPage(
                            setProviderClientPages,
                            provider.providerId,
                            clientPager.page - 1,
                          );
                        }}
                      />
                    ) : null}
                  </>
                ) : null}
                <SettingsRow
                  label={L(
                    `Loaded sessions · ${provider.sessions.length}`,
                    `已加载会话 · ${provider.sessions.length}`,
                  )}
                  hint={L(
                    `${provider.leases.filter((lease) => lease.phase === "held").length} held writer leases · ${RUNTIME_SESSION_PAGE_SIZE} per page`,
                    `${provider.leases.filter((lease) => lease.phase === "held").length} 个持有中的 writer lease · 每页 ${RUNTIME_SESSION_PAGE_SIZE} 条`,
                  )}
                />
                {sessionPager.total === 0 ? (
                  <SettingsRow
                    label={L(
                      "No loaded sessions",
                      "暂无已加载会话",
                    )}
                    hint={L(
                      "Sessions and writer leases appear here after a client creates a session or resumes one through this runtime.",
                      "任意客户端创建或通过当前 runtime resume 会话后，这里会显示会话和 writer lease。",
                    )}
                  />
                ) : (
                  sessionPager.items.flatMap((session) => {
                    const lease = leasesByKey.get(session.key);
                    const sessionRow = (
                      <SettingsRow
                        key={`session-${session.key}`}
                        label={L(
                          `Session ${session.nativeId}`,
                          `会话 ${session.nativeId}`,
                        )}
                        hint={`${session.scope ? `scope ${session.scope} · ` : ""}${lease ? L(`${lease.subscriberIds.length} subscribers`, `${lease.subscriberIds.length} 个订阅者`) : L("no active lease", "无活跃 lease")}`}
                      />
                    );
                    if (!lease) return [sessionRow];
                    return [
                      sessionRow,
                      <SettingsRow
                        key={`lease-${lease.key}`}
                        label={`Lease · ${labelFor(LEASE_PHASE_LABELS[lease.phase]!, english)}`}
                        hint={`owner ${lease.ownerId ?? L("none", "无")} · subscribers ${lease.subscriberIds.length ? lease.subscriberIds.join(", ") : L("none", "无")}`}
                      />,
                    ];
                  })
                )}
                {sessionPager.pageCount > 1 ? (
                  <>
                    <SettingsAction
                      label={L(
                        `Loaded sessions · page ${sessionPager.page + 1} of ${sessionPager.pageCount}`,
                        `已加载会话 · 第 ${sessionPager.page + 1} / ${sessionPager.pageCount} 页`,
                      )}
                      hint={L(
                        `Showing ${sessionPager.start}-${sessionPager.end} of ${sessionPager.total} sessions`,
                        `显示 ${sessionPager.start}-${sessionPager.end}，共 ${sessionPager.total} 条会话`,
                      )}
                      actionLabel={L("Next", "下一页")}
                      disabled={sessionPager.page >= sessionPager.pageCount - 1}
                      onPress={() => {
                        updateProviderPage(
                          setProviderSessionPages,
                          provider.providerId,
                          sessionPager.page + 1,
                        );
                      }}
                    />
                    {sessionPager.page > 0 ? (
                      <SettingsAction
                        label={L(
                          "Previous page of loaded sessions",
                          "返回上一页已加载会话",
                        )}
                        hint={L(
                          `Return to session page ${sessionPager.page}`,
                          `回到会话第 ${sessionPager.page} 页`,
                        )}
                        actionLabel={L("Previous", "上一页")}
                        onPress={() => {
                          updateProviderPage(
                            setProviderSessionPages,
                            provider.providerId,
                            sessionPager.page - 1,
                          );
                        }}
                      />
                    ) : null}
                  </>
                ) : null}
              </SettingsCard>
            );
          })
        ) : !snapshot?.diagnosticsError ? (
          <SettingsCard>
            <SettingsRow
              label={L(
                "Loading provider runtime diagnostics",
                "正在读取 Provider runtime 诊断",
              )}
              hint={
                snapshot?.diagnosticsCheckedAt
                  ? L(
                      `Last checked ${time(snapshot.diagnosticsCheckedAt)}`,
                      `上次检查 ${time(snapshot.diagnosticsCheckedAt)}`,
                    )
                  : L(
                      "Querying runtime, clients, sessions, and leases from the background broker.",
                      "正在查询后台 broker 的 runtime、客户端、会话与 lease 状态。",
                    )
              }
            />
          </SettingsCard>
        ) : null}
        {snapshot?.diagnosticsCheckedAt && !snapshot.diagnosticsError ? (
          <SettingsCard>
            <Text style={styles.notice}>
              {L(
                `Runtime diagnostics checked at ${time(snapshot.diagnosticsCheckedAt)}; refreshing every 4 seconds.`,
                `Runtime 诊断检查于 ${time(snapshot.diagnosticsCheckedAt)}；每 4 秒自动刷新。`,
              )}
            </Text>
          </SettingsCard>
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={L("Discovered Codex threads", "已发现的 Codex 线程")}
      >
        <SettingsCard>
          {threadPager.total > 0 ? (
            threadPager.items.map((thread) => (
              <SettingsRow
                key={thread.threadId}
                label={thread.title}
                hint={`${labelFor(THREAD_LABELS[thread.state]!, english)} · ${thread.cwd} · ${time(thread.updatedAt)}`}
                error={thread.error ?? undefined}
              />
            ))
          ) : (
            <SettingsRow
              label={L(
                "No shared threads discovered",
                "尚未发现共享线程",
              )}
              hint={L(
                "Start Codex Desktop or the Codex CLI runtime through the shared daemon, or create a Codex session in Paseo, and the same thread will appear here.",
                "用 shared daemon 启动 Codex Desktop、Codex CLI 运行时，或在 Paseo 中新建一个 Codex 会话后，这里会出现同一线程。",
              )}
            />
          )}
          {threadPager.pageCount > 1 ? (
            <>
              <SettingsAction
                label={L(
                  `Threads · page ${threadPager.page + 1} of ${threadPager.pageCount}`,
                  `线程列表 · 第 ${threadPager.page + 1} / ${threadPager.pageCount} 页`,
                )}
                hint={L(
                  `Showing ${threadPager.start}-${threadPager.end} of ${threadPager.total} discovered threads · ${DISCOVERED_THREAD_PAGE_SIZE} per page`,
                  `显示 ${threadPager.start}-${threadPager.end}，共 ${threadPager.total} 个已发现线程 · 每页 ${DISCOVERED_THREAD_PAGE_SIZE} 条`,
                )}
                actionLabel={L("Next", "下一页")}
                disabled={threadPager.page >= threadPager.pageCount - 1}
                onPress={() => {
                  setThreadPage(threadPager.page + 1);
                }}
              />
              {threadPager.page > 0 ? (
                <SettingsAction
                  label={L(
                    "Previous page of threads",
                    "返回上一页线程",
                  )}
                  hint={L(
                    `Return to thread page ${threadPager.page}`,
                    `回到线程第 ${threadPager.page} 页`,
                  )}
                  actionLabel={L("Previous", "上一页")}
                  onPress={() => {
                    setThreadPage(threadPager.page - 1);
                  }}
                />
              ) : null}
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={L("Desktop startup", "Desktop 启动方式")}
      >
        <SettingsCard>
          <Text style={styles.notice}>
            {L(
              "After installing the macOS background integration, normal Dock launches also inherit a stable CODEX_APP_SERVER_WS_URL. Desktop and Paseo keep separate subscriptions while the broker keeps one writer for the official daemon.",
              "安装 macOS 后台集成后，普通 Dock / 程序坞启动也会继承稳定的 CODEX_APP_SERVER_WS_URL。Desktop 与 Paseo 各维护自己的订阅，broker 对官方 daemon 只保留一个 writer。",
            )}
          </Text>
          <Text style={styles.warning}>
            {L(
              "Without the background integration, restarting the plugin changes the port and Desktop must be reopened with the launcher. With the integration installed, the broker port and token persist.",
              "未安装后台集成时，插件重启会改变端口，必须用启动助手重新打开 Desktop；安装后 broker 端口和 token 会持久化。",
            )}
          </Text>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={L("Compatibility note", "兼容性提示")}
      >
        <SettingsCard>
          <Text style={styles.warning}>
            {L(
              "Do not enable the Codex shared daemon or Remote Control wrapping from Remote Sessions at the same time. Paseo treats conflicting launch command rewrites as an error, and the thread can no longer be guaranteed to connect through this plugin alone.",
              "请勿同时启用 Remote Sessions 的 Codex shared daemon / Remote Control 包装。两个插件同时改写 Paseo 的启动命令会被 Paseo 判为冲突，也无法保证线程只由当前插件接入。",
            )}
          </Text>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
