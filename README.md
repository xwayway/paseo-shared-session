# Paseo Shared Sessions

Paseo Shared Sessions 让 **Paseo 与原生 Codex 客户端共享同一个实时会话**，重点不是把 Paseo 会话投影到另一个界面，而是让任意一端发起的会话都能被另一端看见、查看和继续输入。

当前支持 Codex。Paseo 发起、Codex Desktop 发起的线程都会进入同一个官方 Codex shared daemon 命名空间，再通过本地 broker 共享实时事件和输入，不再出现“Paseo 里创建的会话只能在 Paseo 里使用”的隔离问题。

相关文档：

- 架构与边界：[OVERVIEW.md](OVERVIEW.md)
- 多 Agent、多客户端路线图：[ROADMAP.md](ROADMAP.md)

## 核心能力

- **双向共享**：Paseo 发起的 Codex 会话可以被 Codex Desktop 或终端 Codex CLI 看到；原生客户端发起的会话也可以由 Paseo 关联并接力。
- **无缝接力**：任意一端都可以查看实时输出、发送新输入、处理审批、改名、继续或 fork 会话，不需要导出、复制历史或重新创建会话。
- **尊重原生锁**：broker 对官方 daemon 只维护一个 writer，不绕过 Codex 的单 writer 保护。
- **按需释放**：客户端只取消自己的订阅；最后一个订阅者退出时，broker 才向上游执行 `thread/unsubscribe` 释放锁。
- **不复制会话**：两端使用同一个原生 thread ID 和同一份实际执行状态，不维护第二份聊天历史。
- **不使用 Remote Control 投影**：会话共享由本地 broker 完成，不依赖把 Paseo 会话投影成 Codex Remote Control 会话。
- **Codex Desktop 可关闭**：日常只需要运行 Paseo；Codex Desktop 可以按需打开，不是运行后台 Codex 会话的必需进程。

## 为什么与以前的“镜像/远程控制”不同

以前，Paseo 启动的 Codex 会话可能是 Paseo 自己的私有子进程。它能被 Paseo 操作，却不在 Codex Desktop 使用的共享 daemon 视图里，所以另一端看不到，也无法用同一个原生 thread ID 平稳接力。

现在的路径是：

```text
Paseo 会话
    -> 插件在 agent.open.before 中注入 bridge
    -> Paseo 启动的 Codex CLI 不再直接创建私有 writer
    -> bridge 连接 Shared Session broker
    -> broker 连接官方 Codex shared daemon
    -> 原生 Codex thread 和 thread ID
```

因此，Paseo 发起的会话从创建时就属于 Codex 原生共享运行时。之后打开 Codex Desktop，或让其他受支持客户端接入 broker，看到的是同一个实时线程，而不是另一个被复制出来的 Paseo 会话。

旧模式与新模式的差别：

| 场景 | 旧模式 | Shared Sessions |
| --- | --- | --- |
| Paseo 创建会话 | 只有 Paseo 能看到，原生 Codex 客户端无法直接加入 | 原生线程直接进入 shared daemon，Desktop 后续可以加入 |
| Desktop 创建会话 | 需要额外导入/镜像，容易变成独立副本 | 自动关联原 thread ID，Paseo 通过同一 broker 接力 |
| 两端同时查看 | 两边状态割裂 | 同一份实时事件广播到各自订阅 |
| 两端先后输入 | 容易遇到 `already has an active writer` | broker 复用唯一上游 writer |
| 一端关闭 | 可能影响另一端 | 只释放该客户端订阅；最后一个退出才释放上游 |
| 历史来源 | 可能出现投影副本或第二份历史 | 始终以官方 Codex thread 为唯一事实来源 |

## 当前支持矩阵

| 客户端或运行时 | 当前状态 | 说明 |
| --- | --- | --- |
| Paseo 主机端 | 已支持 | Paseo 创建或继续 Codex agent 时，插件通过 bridge 将它接入 broker。 |
| Paseo 手机端 / relay | 已支持，经由 Paseo 主机端 | 手机端控制主机上的同一个 Paseo agent；broker 不直接暴露到公网。 |
| Codex Desktop | 已支持 | 安装 macOS 后台集成后，普通 Dock / Finder 启动会自动继承稳定 broker URL；和 Paseo 共享实时会话。 |
| 由 Paseo 启动的 Codex CLI 运行时 | 默认支持 | Paseo 的 Codex provider 实际使用官方 `codex` / `codex app-server` CLI。插件会自动发现 CLI，并将 Paseo 发起的 Codex 会话接入 broker。 |
| 独立终端里的 Codex TUI | 已支持，通过 `paseo-shared-codex` | 独立启动器读取当前 broker endpoint，使用官方 Codex CLI 的 `--remote` 和 Bearer 认证加入共享线程。全局 `codex` 命令保持原样。 |
| `codex exec` 等自动化入口 | 不承诺实时共享 | 非交互执行路径与共享 TUI/app-server 的语义不同，不能仅因为安装了本插件就认为会自动进入共享会话。 |
| Claude Code 或其他 Agent | 尚未支持 | 通用 broker、provider registry、独立 runtime/transport、capability 协议和 Codex adapter 已具备，但当前只注册了 Codex provider。多 provider 适配见 [ROADMAP.md](ROADMAP.md)。 |

### 如何理解“Codex CLI 已经默认支持”

这里需要区分两个层面：

1. **Codex CLI 作为 Paseo 的默认执行运行时：已支持。**
   Paseo 创建 Codex agent 时本来就会调用官方 Codex CLI 的 `app-server`。插件的 `agent.open.before` 会包装这条启动路径，所以即使 Codex Desktop 没有运行，Paseo 发起的工具调用和输入文案仍会经过官方 Codex shared daemon，并可以被之后打开的 Codex Desktop 加入。
2. **用户直接在终端运行 Codex TUI 作为独立客户端：已通过独立启动器支持。**
   普通 `codex` 命令仍然不会被修改；使用 `paseo-shared-codex` 才会读取本机 broker endpoint，并通过 Codex CLI 官方的 `--remote`、Bearer token 和远端线程列表加入共享会话。

所以，“只用 Paseo 也能跑 Codex”和“终端通过独立启动器加入同一个共享会话”都是当前能力；“执行系统原有 `codex` 命令时被静默接管”不是本插件的设计目标。

## 架构概览

```text
Paseo Desktop / Mobile relay
        |
        v
Paseo host agent
        |
        | stdio Codex App Server JSON-RPC
        v
   bridge wrapper ------+
                        |
Codex Desktop ----------+--> Shared Session broker
                        |        |
Terminal Codex CLI      |        | 唯一上游 writer
   (paseo-shared-codex)+        v
                         官方 Codex shared daemon
                                  |
                                  v
                          原生 Codex thread
```

当前有三个关键角色：

1. **Codex shared daemon**：官方 Codex CLI 管理的长期运行服务，持有原生线程、历史、工具执行和 writer 锁。
2. **Shared Session broker**：本地多客户端协调层。对上游只保留一个 writer，对下游为每个客户端维护独立初始化状态、线程订阅和 `thread/loaded/list` 视图。
3. **客户端适配器**：
   - Paseo bridge：把 Paseo 启动的 Codex stdio App Server 连接改为 broker WebSocket。
   - Codex Desktop：通过稳定的 `CODEX_APP_SERVER_WS_URL` 直接连接 broker。
   - 独立 Codex CLI 启动器：把普通 Codex TUI 连接转换为 broker 的远端客户端。

### Provider Capability 协议

每个 provider adapter 必须发布一份由 `shared/provider-capabilities.ts` 定义的版本化 capability manifest：

```text
protocolVersion: 1
providerId: codex
displayName: Codex
sharingMode: live-shared
capabilities:
  - session.live.attach
  - session.read.observe
  - session.input.send
  - session.input.steer
  - session.permission.respond
  - session.rename
  - session.fork
  - session.resume
  - session.list
  - session.history.read
```

协议会拒绝未知、重复或不满足 sharing mode 最低要求的 capability。例如 `live-shared` 至少需要 `session.live.attach` 与 `session.read.observe`；`controlled-handoff` 需要 `session.handoff.controlled` 与 `session.resume`。

Broker 协调快照会发布该 manifest，后续 UI 和适配器可以据此决定是否显示实时共享、受控交接、只能恢复历史或仅镜像，而不是根据 provider 名称猜能力。

当前设置页已经从插件快照读取并显示 provider、sharing mode 和公开能力数量；完整 manifest 仍通过 RPC snapshot 提供给未来客户端。

当前通用 broker 中不包含 `thread/*` 方法、`threadId`、`collaborationMode`、游标字段或其他 Codex App Server 字段。它们全部位于 `server/adapters/codex/codex-adapter.ts`。

### Provider Registry 与独立 Runtime

`ProviderAdapterRegistry` 按 provider ID 注册 `{ adapter, runtime }`。每个 provider runtime 自己负责：

- 上游连接与 endpoint 配置
- 每个 provider 独立的 initialize 状态
- request ID、pending request 和上游 JSON-RPC 错误
- upstream server request 的 active ID
- notification 与客户端响应发送
- 连接关闭时的 pending request 清理

客户端连接也按 provider 路由：

- `/token` 或 Bearer `/` 保持默认 provider，当前默认是 `codex`，兼容 Paseo、Desktop 和 CLI 启动器。
- `/token/<provider-id>` 或 Bearer `/<provider-id>` 连接指定 provider。
- 未知 provider 会以 WebSocket policy violation 关闭，不会回退到 Codex。

Broker 的 presence、session registry、writer lease 和 coordination snapshot 都保留 provider ID。上游通知只广播给同一 provider 的客户端；客户端对 server request 的响应只返回该客户端的 provider runtime，因此不同 provider 即使使用相同请求 ID 也不会串线。

当前只有 Codex runtime 连接官方 Unix App Server socket。后续 provider 只需注册自己的 adapter 与 transport，不需要修改通用 broker。

### Runtime 诊断与分页

设置页的 **Provider Runtime 诊断** 会为每个 provider 显示：

- runtime 连接状态、配置的 endpoint 和错误
- capability manifest 的版本、sharing mode 和公开能力
- 客户端明细：adapter、名称、版本、初始化状态和附着会话数
- 已加载会话：native session ID、scope、订阅者数量
- 对应 writer lease：owner、订阅者和 held/releasing 状态

Broker 提供受 token 保护的 `shared-session/diagnostics` 查询。插件每 4 秒刷新一次，并排除查询本身的临时连接，不会在 UI 中产生虚假客户端。

客户端列表和每个 provider 的已加载会话列表均为每页 6 条；底部“已发现的 Codex 线程”为每页 10 条。每页提供上一页/下一页操作和当前范围提示，避免大量线程时整页无限增长。

详细设计见 [OVERVIEW.md](OVERVIEW.md)。

## 共享与接力过程

1. 第一个客户端请求 `thread/start`、`thread/resume` 或 `thread/fork` 时，broker 把请求发给官方 daemon，并记录该线程的响应模板。
2. 第二个客户端继续同一线程时，broker 不再向上游发送第二个 writer 请求，而是根据缓存元数据、必要的 `thread/read` 和该客户端自己的订阅合成 `thread/resume` 响应。
3. 任意客户端之后的 `turn/start`、`turn/steer`、`turn/interrupt`、改名、审批回复和其他线程请求，都由 broker 转发给同一个上游 writer。
4. Codex 发出的输出、工具事件、状态和标题通知会广播给所有已初始化的订阅者。
5. 一个客户端执行 `thread/unsubscribe` 只删除它自己的订阅；最后一个订阅删除时，broker 才向上游释放线程。
6. 客户端异常断开也走相同清理路径；所有客户端都断开时，broker 关闭上游连接，由 Codex daemon 自动释放全部写锁。

### 活跃 turn 期间

Codex App Server 会把活跃 turn 中的后续输入按自己的 `turn/steer` 规则处理。两端几乎同时输入时，不会产生两个并行 writer。

### 工具审批

上游 server request（包括工具审批）会广播给所有已初始化的客户端。第一个回复被转发并生效，其他迟到回复被忽略。审批 UI 和可用操作仍取决于对应版本的 Paseo / Codex Desktop 能力。

### 配置来源

一个线程第一次由某个客户端取得 writer 时，broker 会把该客户端的线程级 `config` 发给上游。后续客户端加入时不会重新打开正在使用的线程，因此后来的线程级配置不会覆盖当前 writer 的配置。

例如，Codex Desktop 先打开线程、Paseo 后加入时，Paseo 的 `PASEO_AGENT_ID` 不会改动正在运行的 Codex Desktop 线程配置。

## Paseo-only 运行模式

日常可以只保持 Paseo 主机端运行，Codex Desktop 完全关闭：

- 插件会启动或探测官方 Codex shared daemon。
- Paseo 创建的 Codex 会话通过 bridge 进入 broker。
- Paseo 手机端和 relay 继续操作主机上的同一个 Paseo agent。
- Codex 会话、事件和工具执行保存在 Codex 自己的运行时中，不依赖 Desktop 窗口。
- 需要图形界面时再打开 Codex Desktop。它可以通过稳定 broker URL 加入同一个线程。

仍然建议保留 Codex Desktop 安装和登录状态，因为：

- 当前发现逻辑可以使用 `ChatGPT.app` 内置的 Codex CLI。
- CLI 更新、登录凭据和运行时包通常随 Desktop / Codex 安装维护。
- 这不等于要求 Desktop 进程一直运行。

如果 Paseo 主机端完全退出，手机 relay 也会失去主机入口。Codex 会话本身不会被停止或删除；重新打开 Paseo 后可以继续。

## 终端 Codex CLI 独立启动器

P0 启动器位于 `bin/paseo-shared-codex.mjs`，安装 npm bin 后的命令名是 `paseo-shared-codex`。它不会替换或修改全局 `codex`。

直接从项目运行：

```bash
./bin/paseo-shared-codex.mjs
./bin/paseo-shared-codex.mjs resume <thread-id>
```

也可以执行 `npm link` 暴露独立命令：

```bash
npm link
paseo-shared-codex --shared-help
```

启动器会：

1. 读取运行中 broker 的受保护状态文件，也支持测试或诊断时用 `PASEO_SHARED_SESSION_BROKER_URL` 指向本机 endpoint。
2. 拒绝非 `127.0.0.1` broker，避免把 token 发给错误主机。
3. 探测 broker 是否真实可达。
4. 从 `ChatGPT.app`、Codex 包目录或 `PATH` 解析官方 Codex CLI。
5. 以 `codex --remote ws://127.0.0.1:<port> --remote-auth-token-env PASEO_SHARED_SESSION_TOKEN ...` 启动。
6. 把 token 只放在子进程环境变量中，不放入命令行参数。
7. 把剩余参数转发给 Codex；例如 `resume <thread-id>` 或 `fork`。

直接运行 `codex` 仍使用 Codex 自己的普通行为。`codex exec` 等非交互命令不属于当前 P0 的实时 TUI 适配范围。

集成测试通过真实 Codex PTY 验证：

- 启动器完成 broker Bearer 握手。
- 无效 token 和非 loopback endpoint 被拒绝。
- Codex TUI 加入桌面风格客户端已经创建的原生 thread。
- broker 中同一 thread 的 writer lease 出现两个订阅者。

## 自动关联已有线程

除了实时 bridge，插件每 15 秒通过单独的只读发现连接调用 `thread/list`，把 shared daemon 中的 recent 根线程与 Paseo agent 的 persistence handle 进行对比。

如果某个线程已经在 Codex Desktop 或 CLI 运行时中创建，但还没有出现在 Paseo 中，插件会执行：

```text
paseo agent import --provider codex --cwd <cwd> --json -- <threadId>
```

这里的 `import` 只是在 Paseo 中建立对该原生 thread ID 的引用，不是复制聊天记录。完成关联后，Paseo 的后续实时交互仍通过 broker 与同一个上游 writer 共享。

每次扫描最多关联 20 个线程，避免首次启动时一次启动大量 CLI 进程。没有 rollout 的新空线程会暂记为“待关联”，等首个 turn 或 item 落地后重试。只处理 shared daemon 可见的最近 500 个、非临时、非子 agent 的根线程。

## 前置条件

- Paseo `0.22.4` 或更高版本。
- 已安装并登录 ChatGPT / Codex Desktop。
- 存在可执行的 Codex CLI。插件优先使用设置中的 `codexCommand`，否则自动查找：
  - `CODEX_CLI_PATH`
  - `~/.codex/packages/app-server-daemon/current/bin/codex`
  - `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`
  - `PATH` 中的 `codex`
- 存在独立的 Node.js 可执行文件。找不到 Node 时，Paseo 仍可运行，但无法通过 bridge 与 Desktop 共享。

Paseo provider 自己只从 `PATH` 查找 `codex`。首次发现兼容流程见下一节。

## 安装

```bash
/Applications/Paseo.app/Contents/Resources/bin/paseo plugin install git:xwayway/paseo-shared-session
```

本地开发时也可以把上面的 Git source 替换为当前项目目录。安装后重新加载插件即可。

安装后在 **Paseo → Settings → Plugins → Shared Sessions** 中确认：

```text
Codex shared daemon: 运行中
多客户端 writer broker: 单 writer 协调中
自动发现与关联: 上次扫描成功
Codex CLI: 已被 Paseo 发现
```

## 首次发现 Codex CLI

Paseo provider 只从 `PATH` 查找名为 `codex` 的命令，不会直接扫描 `ChatGPT.app`。插件把这段流程补成一次明确、可撤销的选择：

1. 如果 `PATH` 中已有可执行的 `codex`，包括用户自己创建的符号链接，直接使用，不创建新链接，也不接管它。
2. 如果尚未发现，但找到了 ChatGPT / Codex Desktop 内置 CLI，设置页展示目标 CLI 和将要创建的链接路径。
3. 用户允许后，插件在 Paseo 当前 `PATH` 可见的 `~/.local/bin` 或 `~/bin` 中创建 `codex -> <Codex CLI>`，并写入 `.codex.paseo-shared-session.json` 标记。
4. 创建或修复链接后调用 Paseo `providers.refresh()`，无需重启 Paseo。
5. 用户选择“暂不连接”后，插件记住选择，不反复创建或提示；之后仍可在设置页重新连接。
6. 点击“断开”或改为“暂不连接”时，只删除带插件标记且仍指向插件记录目标的链接，不删除 Codex Desktop、Paseo 或已有会话。

安全边界：

- 不覆盖已有普通文件。
- 不接管或删除指向其他程序的符号链接。
- 如果用户手动把插件链接改到其他目标，报告冲突并保留现场。
- 插件管理的链接损坏时可以在授权开启状态下修复。
- `~/.local/bin` 和 `~/bin` 都不在 Paseo 的 `PATH` 中时，明确报告 `needs-path`，不制造无法被 Paseo 看见的假成功链接。

如果当前机器已经有用户自己创建的有效链接：

```text
~/.local/bin/codex -> /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex
```

插件会识别为“已可发现、非插件管理”的现有命令并保持原样。

准备卸载插件时，先在设置页点击“断开”，或在项目目录执行：

```bash
npm run disconnect:codex
```

该命令同样只清理插件管理的链接。Paseo 目前没有卸载前生命周期钩子，不会在插件重载或停用时自动删除链接。

## macOS 无感启动

安装一次后台集成：

```bash
npm run install:desktop
```

安装器会：

1. 把独立 broker 编译到 `~/Library/Application Support/Paseo Shared Sessions/broker-daemon.mjs`。
2. 安装 `~/Library/LaunchAgents/com.paseo.shared-session.broker.plist`，登录后常驻并在异常退出时重启。
3. 把随机端口和 token 固定保存在 `broker-endpoint.json`；插件重载、Paseo 重启和机器重启后地址保持不变。
4. 通过 `launchctl setenv CODEX_APP_SERVER_WS_URL ...` 注入稳定 URL，普通 Dock / Finder 启动的 Codex Desktop 会继承该地址。

不再使用时运行：

```bash
npm run uninstall:desktop
```

卸载器移除 LaunchAgent 和全局环境变量，但不会删除 Paseo 插件配置。

更新插件后如果不想中断当前正在共享的会话，可先原子替换后台 broker 制品而不重启进程：

```bash
npm run stage:desktop
```

当前进程会继续运行内存中的旧版本。等空闲时再重启 LaunchAgent：

```bash
launchctl kickstart -k "gui/$(id -u)/com.paseo.shared-session.broker"
```

重启 broker 会短暂断开已连接客户端；不要在关键 turn 正在执行时重启。重启后新版本会加载 Bearer 认证和 provider-neutral core。

## Codex Desktop 显式启动助手

未安装后台集成时，Desktop 普通启动会创建自己的私有 stdio App Server，不经过 broker。此时先让插件运行，再执行：

```bash
node scripts/launch-codex-desktop.mjs
```

助手会读取 broker 状态，确认进程存活，然后以类似下面的方式启动 Desktop：

```text
open -n -a /Applications/ChatGPT.app \
  --env CODEX_APP_SERVER_WS_URL=ws://127.0.0.1:<port>/<random-token>
```

`CODEX_APP_SERVER_WS_URL` 是当前 Codex Desktop 使用的内部入口，不是稳定公开 API。安装后台 LaunchAgent 后日常不需要再使用这个助手。

## 与 Remote Sessions 的冲突

不要同时启用 `paseo-remote-sessions` 的 Codex shared daemon 或 Remote Control 包装：

- Paseo 在一次 `agent.open.before` 中只接受一个不同的 launch wrap。
- 两个插件同时改写 Codex 启动命令会导致操作失败或退回非预期进程。
- 如果旧插件仍直接持有线程 writer，另一个 writer 可能收到 `already has an active writer`。

建议停用旧插件并重启 Paseo，确认旧 Codex agent 已关闭后再启用本插件。本插件不会修改旧插件或其设置。

## 多 Agent 支持方向

当前只支持 Codex。未来规划包含三个不同维度：

1. **多客户端**：同一个 Codex 会话被 Paseo、Codex Desktop、终端 CLI 等同时或先后接入。当前已完成 Paseo、Desktop 和终端 Codex CLI。
2. **多 provider**：除 Codex 外支持 Claude Code、其他可通过 Paseo 管理的 Agent。
3. **多 Agent 并行**：同一工作区同时运行多个独立 Agent；每个 Agent 保持独立会话和 writer，不把不同 Agent 合并到同一条历史中。

并非所有 Agent 都像 Codex 一样提供可附加的 live daemon。路线图把支持级别分为：

- **Live shared**：同一原生会话可被多个客户端实时观察，并复用唯一 writer。
- **Controlled handoff**：provider 只允许单客户端，broker 通过租约安全释放当前 writer，再由另一端用原会话 ID 恢复；不是实时同屏。
- **External resume only**：只能发现和恢复持久化会话，不能共享实时事件。
- **Mirror only**：只能显示摘要，不宣称支持接力。

具体阶段、接口设计和验收标准见 [ROADMAP.md](ROADMAP.md)。

## 已知边界

- 当前使用本机账号的 `CODEX_HOME`。切换 `CODEX_HOME` 会对应另一套 daemon、线程和关联映射。
- 当前 broker 只监听 `127.0.0.1`，不是跨机器或跨网络会话共享服务；Paseo relay 是远程访问 Paseo 主机 agent 的入口。
- Codex Desktop 的 `CODEX_APP_SERVER_WS_URL`、daemon socket、thread-level config 和部分 App Server 字段属于版本敏感行为，不是稳定第三方 API。
- 官方 Codex shared daemon 未运行或无法发现时，Paseo 会退回私有 Codex 进程。此时 Paseo 自身仍可使用，但不能与 Codex Desktop 共享。
- 只有 `shell_environment_policy.set.PASEO_AGENT_ID` 会从 Paseo 的 `-c` 参数迁移到线程级 `config`。出现其他进程级 `-c` 或未识别 CLI 参数时，包装器会透明退回原来的私有进程。
- Codex Desktop 的 LaunchAgent 注入只在新的 Desktop 进程启动时继承；已经运行的旧进程需要重启才能读取新环境。
- 从终端直接执行 Desktop 二进制会绕过 launchd 全局环境，应使用应用正常启动方式或显式启动助手。
- 独立终端 Codex CLI 需要通过 `paseo-shared-codex` 启动；普通全局 `codex` 不会被静默改写。
- 当前 CLI 远程连接使用 Codex 的实验性 `--remote` 与 `--remote-auth-token-env` 入口。Codex 升级可能改变参数、认证或 TUI 行为，需要由 `verify:cli-adapter` 持续验证。

## 开发与验证

```bash
npm install
npm run verify
npm run verify:core
npm run verify:provider-registry
npm run verify:codex-adapter
npm run verify:cli-adapter
npm run verify:codex-discovery
npm run verify:multiclient
npm run install:desktop
```

- `npm run verify`：构建 bridge 和 CLI 启动器、执行 TypeScript 类型检查，并运行 core、provider registry 与 Codex adapter 契约测试。
- `npm run verify:core`：验证 Session Registry、Client Presence 和 Writer Lease 的身份隔离、在线状态、幂等 attach/detach、owner 转移与释放状态机。
- `npm run verify:provider-registry`：使用两个内存 provider 验证独立 runtime、provider 路由、相同方法/会话/审批 ID 隔离、通知隔离、runtime 诊断查询、单 runtime 故障隔离和最后客户端清理。
- `npm run verify:codex-adapter`：验证 capability manifest、客户端识别、线程方法分类、响应兼容字段、通知状态更新、release 请求和 broker 无 Codex 细节泄漏。
- `npm run verify:cli-adapter`：验证 Bearer 认证、错误 token/非 loopback 拒绝，并使用真实 Codex PTY 验证 CLI 加入已有共享线程。
- `npm run verify:codex-discovery`：在隔离 HOME / PATH 中验证首次授权、创建、修复、清理、已有命令兼容、冲突保护、PATH 不可见和设置迁移。
- `npm run verify:multiclient`：使用隔离 `CODEX_HOME` 启动真实 Codex shared daemon，验证两个 Paseo 风格 bridge 客户端和一个标准 WebSocket Desktop 风格客户端可以：
  - 加入同一线程
  - 双向广播写入和 shell 输出
  - 同步标题修改
  - 保留 `PASEO_AGENT_ID`
  - 释放并重新获取 writer
  - 在 bridge 关闭后保持 daemon 运行

当前集成测试基线为 Paseo `0.22.4` 和 Codex CLI `0.180.0-alpha.5.1`。
