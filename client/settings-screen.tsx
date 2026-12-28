import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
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

const STATE_LABELS = {
  unknown: "未知",
  stopped: "未运行",
  starting: "启动中",
  running: "运行中",
  error: "异常",
} as const;

const THREAD_LABELS = {
  unmirrored: "待关联",
  importing: "关联中",
  mirrored: "已关联",
  failed: "关联失败",
} as const;

const SHARING_MODE_LABELS = {
  "live-shared": "实时共享",
  "controlled-handoff": "受控交接",
  "external-resume-only": "仅恢复原生会话",
  "mirror-only": "仅镜像",
} as const;

const RUNTIME_STATE_LABELS = {
  disconnected: "未连接",
  connecting: "连接中",
  initializing: "初始化中",
  connected: "已连接",
  closed: "已关闭",
} as const;

const LEASE_PHASE_LABELS = {
  held: "持有中",
  releasing: "释放中",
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

function formatTime(value: string | null): string {
  if (!value) return "尚未检查";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SharedSessionSettingsScreen({ theme }: PluginSurfaceProps) {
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
        <Text style={styles.notice}>正在读取共享会话设置…</Text>
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View style={styles.container}>
        <SettingsSection title="共享会话">
          <SettingsCard>
            <SettingsRow label="设置不可用" error={settings.error} />
            <SettingsAction
              label="恢复默认设置"
              hint="重新启用共享 daemon，并恢复自动关联已有线程。"
              actionLabel="恢复"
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
  const daemonLabel = daemon ? STATE_LABELS[daemon.state] : "正在检查";
  const discovery = snapshot?.codexDiscovery;
  const codexCheckAction = (
    <SettingsAction
      label="重新检查 Codex CLI 可发现性"
      hint="只重新检查 PATH 和链接状态；不会覆盖用户文件或其他程序的链接。"
      actionLabel={busyAction === "codex" ? "检查中…" : "重新检查"}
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
      <SettingsSection title="Codex Desktop 发现">
        <SettingsCard>
          {!discovery ? (
            <SettingsRow
              label="正在检查 Codex CLI"
              hint="插件正在确认 Paseo 是否能从 PATH 发现 Codex。"
            />
          ) : null}

          {discovery?.state === "ready" ? (
            <>
              <SettingsRow
                label="Codex CLI 已被 Paseo 发现"
                hint={
                  discovery.managed
                    ? `${discovery.commandPath ?? ""} · 由本插件维护`
                    : `${discovery.commandPath ?? ""} · 使用现有命令，插件不会改动它`
                }
                error={discovery.error ?? snapshot?.providerRefreshError ?? undefined}
              />
              {discovery.managed ? (
                <SettingsAction
                  label="断开插件管理的自动发现"
                  hint={`只删除本插件创建的 ${discovery.shimPath ?? "符号链接"}；不会删除 Codex Desktop、Paseo 或已有会话。`}
                  actionLabel={settings.saving ? "保存中…" : "断开"}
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
                label="发现 Codex Desktop 内置 CLI"
                hint={`Paseo 只按 PATH 查找 codex。允许连接后，本插件会创建 ${discovery.shimPath ?? "~/.local/bin/codex"} → ${discovery.targetPath ?? ""}。`}
              />
              <SettingsAction
                label="允许连接 Codex Desktop"
                hint="符号链接只影响当前用户；创建后会刷新 Paseo 的 provider 发现。"
                actionLabel={settings.saving ? "保存中…" : "允许并连接"}
                disabled={settings.saving}
                onPress={() => {
                  updateCodexDesktopConnection("enabled");
                }}
              />
              <SettingsAction
                label="暂不连接"
                hint="记住这次选择，之后不会自动创建链接；仍可从本页手动开启。"
                actionLabel="暂不连接"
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
                label="已跳过自动连接"
                hint={`Paseo 当前仍无法发现 Codex CLI。需要时可连接 ${discovery.targetPath ?? "Codex Desktop CLI"}。`}
                error={discovery.error ?? undefined}
              />
              <SettingsAction
                label="连接 Codex Desktop"
                hint={`创建插件管理的 ${discovery.shimPath ?? "~/.local/bin/codex"} 符号链接。`}
                actionLabel={settings.saving ? "保存中…" : "连接"}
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
                label="已授权连接，但符号链接尚未就绪"
                hint={`目标 ${discovery.targetPath ?? ""} · 链接 ${discovery.shimPath ?? ""}`}
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {discovery?.state === "checking" ? (
            <SettingsRow
              label="正在检查 Codex CLI"
              hint="检查当前 PATH 与 ~/.local/bin、~/bin；此时不会修改环境。"
            />
          ) : null}

          {discovery?.state === "needs-path" ? (
            <>
              <SettingsRow
                label="Paseo 当前 PATH 看不到用户级 bin 目录"
                hint={`可执行文件 ${discovery.targetPath ?? ""} 已找到，但需要先把 ~/.local/bin 或 ~/bin 加入 Paseo 的 PATH，插件不会假装连接成功。`}
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {discovery?.state === "conflict" ? (
            <>
              <SettingsRow
                label="Codex 命令路径存在冲突"
                hint="插件不会覆盖普通文件、其他程序的链接，或用户重新指向的插件链接。请先自行确认该路径。"
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {discovery?.state === "unavailable" ? (
            <>
              <SettingsRow
                label="找不到可用的 Codex CLI"
                hint="请确认已安装 Codex Desktop，或在插件设置中配置有效的 codexCommand。"
                error={discovery.error ?? undefined}
              />
              {codexCheckAction}
            </>
          ) : null}

          {snapshot?.providerRefreshError && discovery?.state === "ready"
            ? null
            : snapshot?.providerRefreshError ? (
                <SettingsRow
                  label="Paseo provider 刷新失败"
                  error={snapshot.providerRefreshError}
                />
              ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="共享 Codex 会话">
        <SettingsCard>
          <SettingsSwitch
            label="启用共享会话"
            hint="让 Paseo 的 Codex 会话连接本机同一个 Codex shared daemon；不会启用 Remote Control 投影。"
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(next) => update("enabled", next)}
          />
          <SettingsSwitch
            label="自动关联已有 Codex 线程"
            hint="发现 shared daemon 中由 Codex Desktop、CLI 运行时或其他客户端创建、尚未关联 Paseo 的线程后，按原 thread ID 关联，不复制对话。"
            value={values.autoMirrorDesktopThreads}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => update("autoMirrorDesktopThreads", next)}
          />
          <SettingsSwitch
            label="自动启动共享 daemon"
            hint="仅在本机 daemon 尚未运行时执行幂等启动；关闭或离开 Paseo 会话都不会停止 daemon。"
            value={values.autoStartDaemon}
            disabled={settings.saving || !values.enabled}
            onValueChange={(next) => update("autoStartDaemon", next)}
          />
          {settings.saveError ? (
            <SettingsRow label="保存设置失败" error={settings.saveError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="共享运行状态">
        <SettingsCard>
          <SettingsRow
            label="Codex shared daemon"
            hint={`${daemonLabel} · ${daemon?.socketPath || "等待自动检测 socket"}`}
            error={daemon?.error ?? undefined}
          />
          <Text style={daemonTone}>
            {daemon?.checkedAt ? `状态检查于 ${formatTime(daemon.checkedAt)}` : "正在检查 daemon…"}
          </Text>
          <SettingsAction
            label="确保共享 daemon 正在运行"
            hint="不会重启已有 daemon，也不会中断当前运行的 Codex 会话。"
            actionLabel={busyAction === "daemon" ? "启动中…" : "启动"}
            disabled={busyAction !== null}
            onPress={() => {
              void runAction("daemon");
            }}
          />
          <SettingsRow
            label="多客户端 writer broker"
            hint={
              snapshot?.brokerReady
                ? snapshot.brokerExternal
                  ? "单 writer 协调中 · 由 macOS 后台服务常驻"
                  : `单 writer 协调中 · 当前 ${snapshot.connectedClients} 个客户端`
                : "尚未启动"
            }
            error={snapshot?.runtimeError ?? undefined}
          />
          <SettingsRow
            label="自动发现与关联"
            hint={
              snapshot
                ? `上次扫描 ${formatTime(snapshot.lastScanAt)} · 发现 ${snapshot.threads.length} 个线程`
                : "正在读取扫描状态"
            }
            error={snapshot?.lastScanError ?? undefined}
          />
          <SettingsAction
            label="立即发现并关联 Codex 线程"
            hint="只关联同一 shared daemon 中仍然存在的工作目录；失败的线程会在稍后重试。"
            actionLabel={busyAction === "scan" || snapshot?.scanning ? "扫描中…" : "立即扫描"}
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

      <SettingsSection title="Provider Runtime 诊断">
        {snapshot?.diagnosticsError ? (
          <SettingsCard>
            <SettingsRow
              label="Runtime 诊断查询失败"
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
                  hint={`${RUNTIME_STATE_LABELS[provider.runtime.state]} · ${provider.runtime.endpoint ?? "未配置 endpoint"}`}
                  error={provider.runtime.error ?? undefined}
                />
                <SettingsRow
                  label={`Capability Manifest v${provider.protocolVersion}`}
                  hint={`${SHARING_MODE_LABELS[provider.sharingMode]} · ${provider.capabilities.length} 项能力`}
                />
                <SettingsRow
                  label={`客户端 · ${provider.clients.length}`}
                  hint={`${initializedClients} 个已初始化 · ${provider.clients.length - initializedClients} 个未初始化`}
                />
                {clientPager.total === 0 ? (
                  <SettingsRow
                    label="暂无客户端"
                    hint="Paseo、Desktop 或 CLI 客户端连接到该 runtime 后会出现在这里。"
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
                      hint={`${client.initialized ? "已初始化" : "未初始化"} · ${client.adapterId ?? "未知 adapter"}${client.version ? ` · v${client.version}` : ""} · ${client.sessionCount} 个附着会话 · ${client.clientId}`}
                    />
                  ))
                )}
                {clientPager.pageCount > 1 ? (
                  <>
                    <SettingsAction
                      label={`客户端列表 · 第 ${clientPager.page + 1} / ${clientPager.pageCount} 页`}
                      hint={`显示 ${clientPager.start}-${clientPager.end}，共 ${clientPager.total} 个客户端`}
                      actionLabel="下一页"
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
                        label="返回上一页客户端"
                        hint={`回到客户端第 ${clientPager.page} 页`}
                        actionLabel="上一页"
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
                  label={`已加载会话 · ${provider.sessions.length}`}
                  hint={`${provider.leases.filter((lease) => lease.phase === "held").length} 个持有中的 writer lease · 每页 ${RUNTIME_SESSION_PAGE_SIZE} 条`}
                />
                {sessionPager.total === 0 ? (
                  <SettingsRow
                    label="暂无已加载会话"
                    hint="任意客户端创建或通过当前 runtime resume 会话后，这里会显示会话和 writer lease。"
                  />
                ) : (
                  sessionPager.items.flatMap((session) => {
                    const lease = leasesByKey.get(session.key);
                    const sessionRow = (
                      <SettingsRow
                        key={`session-${session.key}`}
                        label={`会话 ${session.nativeId}`}
                        hint={`${session.scope ? `scope ${session.scope} · ` : ""}${lease ? `${lease.subscriberIds.length} 个订阅者` : "无活跃 lease"}`}
                      />
                    );
                    if (!lease) return [sessionRow];
                    return [
                      sessionRow,
                      <SettingsRow
                        key={`lease-${lease.key}`}
                        label={`Lease · ${LEASE_PHASE_LABELS[lease.phase]}`}
                        hint={`owner ${lease.ownerId ?? "无"} · subscribers ${lease.subscriberIds.length ? lease.subscriberIds.join(", ") : "无"}`}
                      />,
                    ];
                  })
                )}
                {sessionPager.pageCount > 1 ? (
                  <>
                    <SettingsAction
                      label={`已加载会话 · 第 ${sessionPager.page + 1} / ${sessionPager.pageCount} 页`}
                      hint={`显示 ${sessionPager.start}-${sessionPager.end}，共 ${sessionPager.total} 条会话`}
                      actionLabel="下一页"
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
                        label="返回上一页已加载会话"
                        hint={`回到会话第 ${sessionPager.page} 页`}
                        actionLabel="上一页"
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
              label="正在读取 Provider runtime 诊断"
              hint={
                snapshot?.diagnosticsCheckedAt
                  ? `上次检查 ${formatTime(snapshot.diagnosticsCheckedAt)}`
                  : "正在查询后台 broker 的 runtime、客户端、会话与 lease 状态。"
              }
            />
          </SettingsCard>
        ) : null}
        {snapshot?.diagnosticsCheckedAt && !snapshot.diagnosticsError ? (
          <SettingsCard>
            <Text style={styles.notice}>
              Runtime 诊断检查于 {formatTime(snapshot.diagnosticsCheckedAt)}；每 4 秒自动刷新。
            </Text>
          </SettingsCard>
        ) : null}
      </SettingsSection>

      <SettingsSection title="已发现的 Codex 线程">
        <SettingsCard>
          {threadPager.total > 0 ? (
            threadPager.items.map((thread) => (
              <SettingsRow
                key={thread.threadId}
                label={thread.title}
                hint={`${THREAD_LABELS[thread.state]} · ${thread.cwd} · ${formatTime(thread.updatedAt)}`}
                error={thread.error ?? undefined}
              />
            ))
          ) : (
            <SettingsRow
              label="尚未发现共享线程"
              hint="用 shared daemon 启动 Codex Desktop、Codex CLI 运行时，或在 Paseo 中新建一个 Codex 会话后，这里会出现同一线程。"
            />
          )}
          {threadPager.pageCount > 1 ? (
            <>
              <SettingsAction
                label={`线程列表 · 第 ${threadPager.page + 1} / ${threadPager.pageCount} 页`}
                hint={`显示 ${threadPager.start}-${threadPager.end}，共 ${threadPager.total} 个已发现线程 · 每页 ${DISCOVERED_THREAD_PAGE_SIZE} 条`}
                actionLabel="下一页"
                disabled={threadPager.page >= threadPager.pageCount - 1}
                onPress={() => {
                  setThreadPage(threadPager.page + 1);
                }}
              />
              {threadPager.page > 0 ? (
                <SettingsAction
                  label="返回上一页线程"
                  hint={`回到线程第 ${threadPager.page} 页`}
                  actionLabel="上一页"
                  onPress={() => {
                    setThreadPage(threadPager.page - 1);
                  }}
                />
              ) : null}
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Desktop 启动方式">
        <SettingsCard>
          <Text style={styles.notice}>
            安装 macOS 后台集成后，普通 Dock / 程序坞启动也会继承稳定的 CODEX_APP_SERVER_WS_URL。Desktop 与 Paseo
            各维护自己的订阅，broker 对官方 daemon 只保留一个 writer。
          </Text>
          <Text style={styles.warning}>
            未安装后台集成时，插件重启会改变端口，必须用启动助手重新打开 Desktop；安装后 broker 端口和 token 会持久化。
          </Text>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="兼容性提示">
        <SettingsCard>
          <Text style={styles.warning}>
            请勿同时启用 Remote Sessions 的 Codex shared daemon / Remote Control 包装。两个插件同时改写 Paseo 的启动命令会被
            Paseo 判为冲突，也无法保证线程只由当前插件接入。
          </Text>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
