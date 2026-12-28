# Shared Sessions 架构说明

## 产品定位

Shared Sessions 是一个本地 **会话共享与接力层**，不是 Remote Control 投影器，也不是聊天记录同步器。

它解决的问题是：

> Paseo 发起的 Agent 会话，能否被原生客户端看见并继续；原生客户端发起的会话，能否被 Paseo 无缝接手。

当前实现以 Codex 为 provider，支持 Paseo、Codex Desktop 和独立终端 Codex CLI 共享同一个 live Codex thread。CLI 既是 Paseo 默认使用的底层 Codex 运行时，也可以通过独立 `paseo-shared-codex` 启动器作为终端客户端加入 broker。全局 `codex` 命令保持原样。

术语：

- **Provider**：实际执行 Agent 的产品，例如 Codex、Claude Code。
- **Native session / thread**：provider 自己创建并持久化的会话，是历史、工具调用和 writer 锁的唯一事实来源。
- **Client**：观察或操作原生会话的前端，例如 Paseo、Codex Desktop、未来的终端 Codex CLI。
- **Broker**：协调多个客户端访问同一个 provider runtime 的本地服务。
- **Writer**：provider 允许修改某个原生会话的唯一活跃执行者。

## 当前架构

```text
                         Paseo Mobile / Relay
                                  |
                                  v
                            Paseo Host
                                  |
                         agent.open.before wrap
                                  |
                                  v
                         Paseo stdio bridge
                                  |
                                  |
Codex Desktop --------> Shared Session Broker
Codex CLI launcher --->       |
                                  |
                                  | 唯一上游 writer
                                  v
                     Official Codex shared daemon
                                  |
                                  v
                        Native Codex thread
```

### 1. 官方 Codex shared daemon

`CodexDaemonManager` 探测或幂等启动官方命令：

```text
codex app-server daemon start
```

它不会停止已经运行的 daemon。daemon 保存原生线程、rollout、工具执行状态和单 writer 约束。

共享 daemon 位于当前账号的 `CODEX_HOME` 下。当前默认 socket 是：

```text
~/.codex/app-server-control/app-server-control.sock
```

### 2. Paseo bridge

Paseo 创建或打开 Codex agent 时，插件在 `agent.open.before` 返回一个 `wrap`：

```text
<node> <bridge-script> --broker-url <url> -- <codex> app-server ...
```

Bridge 位于 Paseo 启动的 Codex 进程和外部世界之间。它读取 Codex stdio JSON-RPC：

- 把客户端请求转发到 broker。
- 把 broker 返回的通知和请求写回 Paseo 的 stdin/stdout。
- 把线程级配置合并到 `thread/start`、`thread/resume`、`thread/fork`。
- 当启动命令不兼容时退回直接执行目标 Codex，而不是破坏 Paseo 会话。

因此 Paseo 启动的 Codex thread 不再绕过 shared daemon 创建私有状态。

### 3. Shared Session broker

Broker 在本地 loopback 端口运行，并只接受 URL 中带有效 capability token 的客户端。当前职责：

- 对官方 daemon 只维护一个上游 WebSocket。
- 初始化上游一次，并为每个下游客户端独立执行 `initialize` 响应。
- 缓存 `thread/start`、`thread/resume`、`thread/fork` 的响应模板。
- 合成第二个及后续客户端的 `thread/resume`，避免重复获取 writer。
- 给每个客户端维护独立的 loaded thread 集合。
- 广播通知和 server request。
- 将任意客户端发来的 turn、控制、审批和线程请求转发给唯一上游 writer。
- 跟踪最后一个订阅者，并在空闲时向上游执行 `thread/unsubscribe`。
- 客户端断开时清理它自己的订阅；全部断开时关闭上游连接释放锁。

Broker 不理解 Paseo 或 Codex Desktop 的用户身份。它只理解 App Server 客户端协议和 Codex thread 订阅。

协调状态由三个 provider-neutral core 对象承载：

- `SessionRegistry`：按 provider、scope 和 native session ID 注册原生会话；不同 provider 的同名 ID 不会碰撞。
- `ClientPresence`：记录客户端 adapter、初始化状态、附着会话和连接时间。
- `WriterLeaseManager`：记录当前 writer owner、订阅者、held/releasing 状态，并在 owner 离开时把租约转给其他订阅者。

第四个跨接口契约是 `ProviderCapability` manifest，定义在 `shared/provider-capabilities.ts` 并由 core 重新导出：

- 协议版本、provider ID、显示名和 sharing mode。
- live attach、observe、send、steer、审批、rename、fork、resume、list、history 等 capability。
- 不同 sharing mode 的最低能力校验。
- 未知、重复和缺失必需能力会在注册 adapter 时被拒绝。

Codex 专属的 `thread/start`、`thread/resume`、`thread/fork`、`thread/loaded/list`、`thread/unsubscribe`、`thread/read`、通知字段和响应兼容字段全部位于 `server/adapters/codex/codex-adapter.ts`。通用 broker 只按 adapter 返回的 create/attach/detach/passthrough/list 决策协调。

`ProviderAdapterRegistry` 为每个 provider 绑定独立 runtime/transport。客户端通过默认路由或 `/<provider-id>` 路由进入所属 provider；通知和 server request 响应只在同一 provider 内流转。每个 runtime 发布 `disconnected / connecting / initializing / connected / closed` 状态以及 endpoint 和错误。

Broker 的 `shared-session/diagnostics` 控制方法返回 provider manifest、runtime 状态、客户端、会话和 lease 聚合，并排除查询连接自身。设置页使用该快照展示每个 provider 的明细；客户端列表和已加载会话每页 6 条，发现线程每页 10 条。

### 4. Codex Desktop 适配

Codex Desktop 当前可以通过内部环境变量直接连接远端 App Server：

```text
CODEX_APP_SERVER_WS_URL
```

没有后台集成时，`scripts/launch-codex-desktop.mjs` 读取 broker 状态，再以该环境变量启动 Desktop。

安装 macOS 后台集成后：

1. LaunchAgent 常驻运行独立 broker。
2. 端口与 token 保存在应用支持目录。
3. broker 启动时执行 `launchctl setenv CODEX_APP_SERVER_WS_URL ...`。
4. 之后从 Dock、Finder 或 Spotlight 正常启动的 Desktop 自动继承地址。

Broker URL 是内部、版本敏感的接口，不代表 Codex Desktop 提供稳定的第三方远程共享 API。

### 5. 终端 Codex CLI 启动器

`paseo-shared-codex` 不替换全局 `codex`。启动器读取受保护的 broker 状态，只允许连接 `127.0.0.1`，把 endpoint 中的 capability token 放入子进程环境变量，再用官方 Codex CLI 的：

```text
codex --remote ws://127.0.0.1:<port> \
  --remote-auth-token-env PASEO_SHARED_SESSION_TOKEN \
  <forwarded arguments>
```

启动 broker 的 WebSocket 服务同时接受旧的 URL path token 和新的 Bearer Authorization header，但不会向非 loopback 地址暴露服务。

### 6. Paseo 中的自动关联

实时共享依赖客户端进入 broker；历史发现解决的是“原生线程已经存在，但 Paseo 还没有对应 agent”的情况。

`SharedSessionService` 使用单独的只读连接调用 `thread/list`，将 recent root thread 与 Paseo agents 的 persistence handle 比较。缺少映射时执行：

```text
paseo agent import --provider codex --cwd <cwd> --json -- <threadId>
```

这是“把 Paseo 关联到已有原生 thread ID”，不是复制会话内容。之后 Paseo 的实时交互仍进入同一个 broker。

自动关联有以下限制：

- 最多处理 shared daemon 可见的最近 500 个线程。
- 不关联 ephemeral、子 agent 或 Codex 自动 metadata 线程。
- 每次扫描最多发起 20 个 import，避免首次启动时形成进程风暴。
- 新线程可能尚无 rollout，需要在首个 turn 或 item 落地后重试。

### 7. Codex CLI 发现

Paseo provider 只从 `PATH` 查找 `codex`，不会扫描 `ChatGPT.app`。插件把 CLI 发现作为独立边界处理：

- 已有有效命令时直接使用，不接管。
- 找不到时检查配置值、Codex 包目录、`ChatGPT.app` 内置 CLI 和 `PATH`。
- 如果 Paseo `PATH` 可见 `~/.local/bin` 或 `~/bin`，请求用户授权后创建带插件标记的链接。
- 创建或修复成功后调用 `providers.refresh()`。
- 普通文件、其他程序的链接和被用户改向的链接不会被覆盖。
- PATH 不可见时明确报告，不生成“看似创建成功但 Paseo 看不到”的链接。

CLI 发现成功只表示 Paseo 可以使用 Codex CLI。终端 TUI 作为客户端时仍需通过 `paseo-shared-codex` 启动；普通全局 `codex` 不会被接管。

## 客户端支持边界

### 已支持

- Paseo 主机端发起的 Codex agent。
- Paseo 手机端通过 relay 操作主机上的同一个 agent。
- 安装后台集成后的 Codex Desktop。
- 作为 Paseo Codex provider 底层运行时的官方 Codex CLI。
- 通过 `paseo-shared-codex` 启动的终端 Codex TUI。

### 尚未自动支持

- `codex exec` 等自动化入口的实时共享。
- Claude Code 或其他 provider。

独立终端 CLI 适配器使用 Codex 实验性的 `--remote` 与 Bearer 认证。实现刻意选择独立命令，而不是把全局 `codex` 替换成包装脚本，以免影响普通 CLI 用法、升级和自动化。

## 锁模型

Codex 的 writer 锁保护的是单个原生 thread。Broker 的策略是：

```text
一个 native thread -> 一个上游 writer
一个 native thread -> N 个下游 client subscriptions
```

不是：

```text
一个 client -> 一个私有 writer
```

这使多客户端共享不依赖关闭 provider 锁，而是让多个下游订阅在 broker 层复用同一个合法 writer。

### 生命周期

1. 第一个客户端获取 writer。
2. 后续客户端订阅同一个 thread，broker 合成 resume 响应。
3. 任意客户端发送运营请求，broker 转发到同一 writer。
4. 一个客户端退订时，只从 thread 的客户端集合中删除它。
5. 最后一个客户端退订或断开时，broker 调用上游 `thread/unsubscribe`。
6. 所有客户端都断开后，上游连接关闭，provider runtime 自行完成清理。

### Turn 与审批

- 活跃 turn 中来自另一端的输入按 Codex 自己的 `turn/steer` 规则处理。
- Provider server request 广播到所有已初始化客户端。
- 第一个审批或 server-request 响应获胜，迟到响应被忽略。
- 某个客户端崩溃不释放其他客户端的订阅。

### 配置归属

首个 writer 决定了线程级 config。后续客户端加入时不重新打开线程，因此不会覆盖首个 writer 的线程配置。例如先由 Desktop 打开线程时，后加入的 Paseo `PASEO_AGENT_ID` 不会改动该线程。

## 运行模式

### Paseo-only

Codex Desktop 不是运行共享 Codex 会话的必需进程。Paseo 主机端运行即可：

- 启动 shared daemon。
- 通过 bridge 连接 broker。
- 使用官方 Codex CLI 执行会话。
- 通过 Paseo relay 接受手机端操作。

Codex Desktop 保持安装和登录即可，需要图形界面时再启动。

### Paseo + Desktop

Desktop 启动后通过稳定 broker URL 加入同一个 daemon。两端各自维护订阅，共享相同实时事件和 thread ID。

### 仅 Desktop

Codex Desktop 可以独立使用。之后打开 Paseo 时，自动关联逻辑会把 daemon 中尚无 Paseo agent 的 root thread 按原 thread ID 关联进来。

## 安全与失败边界

- Broker 只绑定 `127.0.0.1`。远程访问通过 Paseo relay，不直接暴露 broker。
- Broker URL 中的 capability token 防止本机任意无 token WebSocket 连接。
- Bridge 遇到未知 CLI 参数会透明退回原命令，不强行改写导致 Codex 无法启动。
- Node.js 不可用时无法共享，但 Paseo 仍可退回私有 Codex 进程。
- Codex daemon 不可用时，Paseo 自身仍可工作，只是无法和其他客户端共享。
- 旧 `paseo-remote-sessions` 的 Codex wrapping 不应同时启用，否则同一个 `agent.open.before` 会发生 launch wrap 冲突。

## 多 Agent 演进

当前 broker 的 Session Registry、Client Presence、Writer Lease、Provider Capability、Provider Adapter Registry 和每 provider 独立 runtime/transport 已从 Codex 协议中抽出；Codex method、通知和字段已迁入独立 adapter。后续多 provider 工作主要是注册第二个真实 provider runtime，而不是继续改造通用 broker。

下一阶段的架构方向：

1. 已抽出 Session Registry、Client Presence、Writer Lease、Capability、Adapter Registry 和 provider-scoped runtime。
2. 已交付终端 Codex CLI 独立启动器、Bearer 认证和真实 PTY 集成测试。
3. 为第二个候选 provider 实现 adapter 与独立 transport，并注册到现有 registry。
4. 调研 Claude Code / Paseo ACP provider 是否具备可附加的 live runtime；如果不具备，只能提供受控 handoff。
5. 再增加同一工作区的多 Agent 注册、选择和状态展示。

完整分阶段计划、接口草案和验收标准见 [ROADMAP.md](ROADMAP.md)。

## 源码布局

- `server/broker/broker.ts`：provider-neutral 单 writer 协调、订阅、广播和自动释放。
- `server/core/session-registry.ts`：provider-neutral 原生会话注册与身份隔离。
- `server/core/client-presence.ts`：客户端在线、adapter、初始化与会话附着状态。
- `server/core/writer-lease.ts`：writer owner、订阅者、owner 转移与释放状态机。
- `shared/provider-capabilities.ts`：前后端共用的版本化 capability manifest、sharing mode 与能力校验。
- `shared/broker-diagnostics.ts`：broker 诊断控制方法名。
- `server/core/provider-capabilities.ts`：core 对共享 capability 协议的重新导出。
- `server/core/provider-adapter.ts`：通用 provider adapter 合约和请求/通知决策类型。
- `server/core/provider-registry.ts`：按 provider ID 注册 adapter/runtime，执行默认 provider 路由和 manifest 汇总。
- `server/adapters/codex/codex-adapter.ts`：Codex method 分类、响应合成、通知更新和 capability manifest。
- `server/adapters/codex/runtime.ts`：Codex 独立 runtime、initialize、request、server-request 响应和断线清理。
- `server/adapters/default-registry.ts`：当前默认可选 provider 的 Codex registry 工厂。
- `server/broker/websocket-server.ts`、`server/transport/unix-websocket.ts`：无第三方依赖的本机 WebSocket 服务端与客户端。
- `server/adapters/codex/bridge/entry.ts`：Paseo 启动 Codex 时使用的 stdio bridge 源码。
- `server/adapters/codex/cli-launcher.ts`、`bin/paseo-shared-codex.mjs`：终端 Codex CLI 独立启动器。
- `server/adapters/codex/service.ts`：Codex daemon 管理、自动关联、provider 刷新和 UI snapshot。
- `server/adapters/codex/discovery.ts`：PATH 可发现性、授权后续创建、插件标记和保守清理。
- `server/adapters/codex/daemon.ts`：官方 shared daemon 的探测与幂等启动。
- `server/adapters/codex/socket-rpc.ts`：Codex daemon 的发现与诊断 RPC 客户端。
- `server/adapters/codex/environment.ts`：Codex CLI 与 `CODEX_HOME` 解析。
- `server/adapters/codex/standalone-broker.ts`：稳定后台 broker 的 Codex 运行时入口。
- `server/adapters/codex/generated/`：由构建脚本生成的 bridge 与 CLI 启动器制品。
- `server/broker-state.ts`：插件与 Desktop 启动助手之间的状态传递。
- `client/settings-screen.tsx`：状态、发现授权、控制、诊断和线程列表。
- `scripts/verify-multiclient.mjs`：真实 Codex daemon 上的多客户端接力测试。
- `scripts/verify-codex-discovery.mjs`：隔离 HOME / PATH 的 CLI 发现与迁移测试。
- `scripts/verify-core.mjs`：Session Registry、Client Presence、Writer Lease 契约测试。
- `scripts/verify-codex-adapter.mjs`：Codex adapter 与 capability 协议契约测试。
- `scripts/verify-provider-registry.mjs`：双 provider registry、路由、runtime 故障和请求 ID 隔离测试。
- `scripts/verify-cli-adapter.mjs`：真实 Codex PTY 的 broker 认证与同 thread 加入测试。
- `scripts/install-desktop-integration.mjs`：macOS LaunchAgent 安装与卸载。

当前集成基线为 Paseo `0.22.4` 和 Codex CLI `0.180.0-alpha.5.1`。共享 daemon socket、Desktop WebSocket URL、App Server 方法和线程级 config 都是版本敏感接口，provider adapter 需要按版本维护兼容层。

Codex 专属的 daemon、发现、RPC、bridge、CLI 启动器、环境解析和运行时装配均位于 `server/adapters/codex/`；通用 broker、协调核心和 Unix WebSocket 不依赖 Codex 类型。
