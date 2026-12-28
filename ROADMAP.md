# 多 Agent 与多客户端路线图

## 指导原则

后续扩展必须继续围绕一个核心目标：

> 任意受支持的客户端发起的原生会话，都可以被另一个受支持客户端看见并接力；会话历史、thread ID 和 provider 锁仍以原生 runtime 为准。

路线图的优先级顺序是：

1. 先保证“会话共享和无缝接力”正确。
2. 再扩大客户端种类。
3. 再扩大 provider 种类。
4. 最后增加同一工作区里的多 Agent 并行管理。

不能用“历史导入”“聊天记录复制”或“Remote Control 投影”冒充实时共享。如果一个 provider 不具备可附加的 live runtime，只能标记为降级的受控 handoff，并在产品中明确说明。

## 三个不同维度

| 维度 | 含义 | 当前状态 |
| --- | --- | --- |
| 多客户端 | 同一个原生会话被多个前端观察和接力 | Codex 的 Paseo + Codex Desktop + 终端 Codex CLI 启动器已支持 |
| 多 provider | 不同品牌的 Agent 都能使用相同共享模型 | 当前仅 Codex；Claude Code 等尚未支持 |
| 多 Agent 并行 | 同一工作区同时运行多个独立 Agent，并按需切换或并排查看 | 尚未设计为共享会话层的一等能力 |

多 Agent 并行不等于把多个 Agent 合并成一条 thread。每个 Agent 仍应有独立 provider、原生 session ID、writer lease、审批和持久化历史。

## 当前基线

版本 `0.1.x` 已具备：

- 官方 Codex shared daemon 的探测和幂等启动。
- Paseo 侧 Codex 启动包装和 stdio bridge。
- 一个上游 writer、多个下游客户端订阅的 broker。
- Paseo 与 Codex Desktop 的双向输入、事件和标题共享。
- 最后一个订阅者离开时自动释放 writer。
- macOS LaunchAgent 常驻 broker 和稳定 endpoint。
- Paseo 自动关联 shared daemon 中已有的原生 Codex thread。
- Codex CLI 首次发现、授权链接、provider 刷新和安全清理。
- Paseo-only 运行：Codex Desktop 关闭时，Paseo 仍通过官方 Codex CLI 使用 shared daemon。
- `paseo-shared-codex` 独立终端启动器：读取受保护 broker endpoint、Bearer 认证和官方 `codex --remote`。
- Broker 使用的 provider-neutral Session Registry、Client Presence 和 Writer Lease 初版。
- 版本化 Provider Capability 协议、Codex capability manifest 和独立 Codex adapter。
- Provider Adapter Registry、provider ID 路由，以及每个 provider 独立的 runtime/transport。
- Codex runtime 独立维护 socket、initialize、request ID、pending request 和 server-request 响应。
- 双 fake provider 集成测试证明相同方法名、session ID、审批 ID 和通知不会跨 provider 串流。
- 通用 broker 中已移除 Codex `thread/*` method、thread 字段和响应兼容字段。
- 真实 Codex PTY 测试：终端 TUI 可加入桌面风格客户端创建的原生 thread，同 thread 租约出现两个订阅者。
- `shared-session/diagnostics` 聚合查询和设置页 Provider Runtime 诊断卡：runtime 状态、客户端、已加载会话、writer lease。
- 客户端与已加载会话每页 6 条、发现线程每页 10 条的分页 UI。

当前未交付：

- `codex exec` 等非交互入口的实时会话共享。
- Codex provider 以外的适配器。
- 第二个真实 provider 的 adapter/runtime、通用 handoff executor。
- 同一工作区的多 provider / 多 Agent 管理界面。

## 目标分层

```text
Clients
  Paseo | Codex Desktop | Terminal Codex | Claude Code client | ...
                              |
                              v
Provider adapters
  CodexAdapter | ClaudeAdapter | AcpAdapter | ...
                              |
                              v
Shared Session Core
  Session registry
  Client presence
  Writer lease / handoff
  Subscription and event fanout
  Permission arbitration
                              |
                              v
Native provider runtime
  Codex shared daemon | Claude runtime | Provider session store
```

Shared Session Core 不保存第二份 Agent 内容，只保存协调状态：

- 哪个 provider 和原生 session ID
- 哪个机器、账号或配置域
- 当前哪些客户端在线
- 当前 writer / lease 属于谁
- provider 支持哪些共享能力
- 连接与释放是否仍在进行

## 能力等级

未来的 provider 必须先按能力分级，界面和 API 不得把低等级显示成 live shared。

### Level A — Live shared

条件：

- provider 允许一个合法 writer 与多个观察/输入订阅同时连接。
- 原生 session ID 对所有客户端一致。
- 新客户端可以加入正在运行的会话。
- 断线不会静默丢失其他客户端的 writer。
- provider 的 turn、审批和工具事件可以完整映射。

产品表现：

- “实时共享”
- 两端可同时查看
- 任意一端可以按 provider 规则发送输入

Codex 当前是该等级。

### Level B — Controlled handoff

条件：

- provider 同一时刻只允许一个客户端持有会话。
- 官方入口支持保存、关闭或释放，再由另一端用同一 session ID resume。
- 可以可靠确认旧 writer 已释放。

产品表现：

- “安全交接”，不能显示为同时在线
- 发起交接时先释放一端，再恢复另一端
- 如果释放失败，拒绝另一端 resume，避免 `already has an active writer`
- 用户能看到当前控制端

这是一种有价值的降级，但不是当前 Codex 那样的无缝实时同屏。

### Level C — External resume only

条件：

- 可以列出和恢复原生历史。
- 没有可共享的实时事件或可控 writer 交接。

产品表现：

- 只显示“发现历史 / 从此继续”
- 不宣传会话共享

### Level D — Mirror only

只有静态摘要或界面投影，没有可靠的原生 attach/resume 能力。

产品表现：

- 明确标记“仅镜像”
- 不提供共享发送或无缝接力承诺

## Phase 1：Provider-neutral 协调核心与 Capability 协议（已落地）

目标是把当前 Codex broker 中可复用的协调逻辑，与 Codex JSON-RPC 细节分开。初版已经交付并由现有 Codex broker 实际使用：

- `server/core/session-registry.ts`
- `server/core/client-presence.ts`
- `server/core/writer-lease.ts`
- `shared/provider-capabilities.ts`
- `server/core/provider-adapter.ts`
- `server/core/provider-registry.ts`
- `server/adapters/codex/codex-adapter.ts`
- `server/adapters/codex/runtime.ts`
- `server/adapters/default-registry.ts`
- `scripts/verify-core.mjs`
- `scripts/verify-codex-adapter.mjs`
- `scripts/verify-provider-registry.mjs`

### 需要抽取的模型

- `SessionKey`
  - provider ID
  - native session ID
  - provider config/home
  - host identity
  - owning account / profile
- `ClientPresence`
  - client ID
  - adapter ID
  - visibility state
  - subscribed session IDs
- `WriterLease`
  - current writer
  - subscribers
  - acquisition / release / handoff state
  - heartbeat and stale-owner policy
- `ProviderCapabilities`
  - live attach
  - subscriber read-only
  - concurrent turn / steer
  - controlled handoff
  - persisted resume
  - approvals
  - fork
  - rename
  - history replay
- `ProviderAdapter`
  - list sessions
  - attach as writer
  - attach as subscriber
  - detach
  - release writer
  - send input / interrupt
  - encode permission response
  - emit normalized events

### 当前与目标模块

- `server/broker/broker.ts`：已改为 provider-neutral 协调器；不再包含 Codex method 或 thread 字段。
- `server/core/session-registry.ts`：已存在的 provider-neutral session 注册表。
- `server/core/client-presence.ts`：已存在的客户端连接、初始化和会话附着状态。
- `server/core/writer-lease.ts`：已存在的 writer owner、订阅者和释放状态机。
- `shared/provider-capabilities.ts`：已存在的前后端共用版本化 capability manifest 与 sharing mode 校验。
- `server/core/provider-adapter.ts`：已存在的 adapter 合约与 create/attach/detach/passthrough 决策。
- `server/core/provider-registry.ts`：已存在的 provider adapter/runtime 注册与解析。
- `server/adapters/codex/codex-adapter.ts`：已存在的 Codex method、通知和响应字段适配。
- `server/adapters/codex/runtime.ts`：已存在的独立 Codex Unix WebSocket transport。
- `server/adapters/default-registry.ts`：当前默认 Codex provider 注册工厂。
- `server/adapters/codex/cli-launcher.ts`：已存在的终端 Codex 启动器。
- 未来可继续拆分 `server/core/fanout.ts`、第二 provider transport、通用 provider runtime factory 和 handoff executor。

### 完成标准

- 现有 Codex 多客户端行为保持不回退。
- Codex 专属 method、thread 字段和 config 处理不泄漏到 core。
- Core 可以在单元测试中使用 fake provider 驱动。
- 所有 provider 能力都能在 UI 中查询和降级。

## Phase 2：独立终端 Codex CLI 适配器（P0 已落地，继续硬化）

### 已完成

插件已经提供 `paseo-shared-codex` 独立启动器：

- 不替换或修改全局 `codex`。
- 读取受保护的运行中 broker endpoint。
- 拒绝非 loopback endpoint。
- 通过 `PASEO_SHARED_SESSION_TOKEN` 子进程环境变量发送 Bearer token，token 不进入命令行参数。
- 使用官方 `codex --remote` 和 `--remote-auth-token-env`。
- 转发 `resume <thread-id>`、`fork` 和普通 Codex TUI 参数。
- 支持 `PASEO_SHARED_CODEX_COMMAND` 显式选择 Codex CLI。
- broker WebSocket 同时接受旧 URL path token 和 Bearer Authorization。
- 真实 Codex PTY 测试已验证终端 TUI 加入桌面风格客户端创建的原生 thread，租约订阅者从 1 增加到 2。

### 仍需硬化

1. 为交互式 PTY 增加终端创建 thread、发送输入、steer、审批和中断测试。
2. 验证并记录 `resume --last` 在不同 Codex 版本中的选择规则；确定性的 `resume <thread-id>` 已验证。
3. 验证终端异常退出、Ctrl-C、窗口关闭、挂起恢复和断线重连只释放自身订阅。
4. 覆盖 Paseo 创建、终端加入、Desktop 再加入、任意关闭顺序的完整组合。
5. 为 Codex CLI 升级建立 `verify:cli-adapter` 版本兼容矩阵。
6. 评估可选启动器安装命令；实现时仍不得占用全局 `codex` 名称。

### 当前验收

- 无效 Bearer token 与非 loopback broker 被拒绝。
- 启动器完成真实 Codex TUI 握手与初始化。
- 终端 TUI 加入已有 thread，同一 lease 中出现两个订阅者。
- 普通 `codex` 命令保持未修改。
- 最后一个客户端释放 writer 的常规行为继续由 multiclient 回归覆盖。

## Phase 3：Claude Code 适配调研与实现（P1）

不能仅因为 Paseo 支持 Claude Code，就认为可以与外部 Claude 客户端实时共享。需要先确认 Paseo 使用的 Claude 运行时以及官方客户端是否存在稳定 attach 能力。

### 调研问题

- Paseo 的 Claude provider 使用何种底层入口：ACP、SDK、CLI 还是其他方式。
- 同一 Claude session ID 能否被两个客户端同时观察。
- 是否有官方 writer 锁、订阅、resume、fork 和审批协议。
- 外部 Claude 客户端是否允许连接本机共享 runtime。
- Paseo 的实时事件能否在不修改 provider 的情况下双向转发。
- 如果只能单 writer，能否可靠关闭/释放旧端后再 resume。

### 两种结果

#### 有 live attach 能力

实现 `ClaudeAdapter`，提供与 Codex 同等的 Level A 能力：

- Paseo 与原生 Claude 客户端共享实时事件。
- 复用唯一 writer 或 provider 官方订阅机制。
- 审批、turn、tool event 和 session ID 保持一致。

#### 只有独占 writer 和 resume

实现 Level B controlled handoff：

- 顶层 lease 标明当前控制端。
- 交接前释放旧 writer。
- 确认释放后才允许另一端 resume。
- UI 明确显示这是“交接”，不是同时共享。

如果没有可靠释放确认，不得自动尝试双端 resume。

### 验收

- 同类测试矩阵覆盖创建、查看、输入、审批、退出和恢复。
- 不支持的实时共享能力不显示。
- 切换失败时保留旧端会话和诊断信息，不丢历史。

## Phase 4：其他 provider 与通用 ACP 适配（P2）

在 Codex 和 Claude 的经验稳定后，再评估：

- 支持 ACP 的 Agent。
- 有稳定持久化 session 和 resume API 的 CLI Agent。
- 有本地 daemon / WebSocket App Server 的 Agent。

通用 ACP adapter 只能复用已经验证的协议行为。不同 provider 的锁、审批、turn steering、fork 和持久化语义不一致时，必须通过 capability 显式声明。

新增 provider 的最低门槛：

1. 原生 session ID 可稳定保存和恢复。
2. 能检测或控制已有 writer。
3. 能映射主要用户输入和输出事件。
4. 不复制或伪造 provider 历史。
5. 有隔离环境下的集成测试。

## Phase 5：同一工作区的多 Agent

实现多 provider 后，增加工作区级编排能力。

### 目标

- 同一工作区同时存在多个独立 Agent。
- 用户可按 provider、状态、最后更新时间查看。
- 每个 Agent 显示当前连接了哪些客户端。
- 从任意客户端创建、恢复或删除独立会话。
- 允许两个不同 Agent 并行修改工作区，并继续使用各自 provider 的沙箱和审批规则。

### 明确约束

- 不同 Agent 之间不自动共享上下文、审批或 writer。
- 不会把多个 Agent 的输出合并成一个原生 session。
- 同一个原生 session 仍只有一个 writer。
- “多 Agent 并行”与“多客户端共享同一个 Agent”是两个独立功能。
- 文件冲突由用户、Agent 和工作区规则处理，broker 不做隐式合并。

### 可能需要的能力

- Workspace session registry。
- Provider / account / workspace 过滤。
- 每个 session 的 client presence 和 lease 状态。
- 会话所有权和可见性标签。
- 一键 detach all、reload 客户端和诊断视图。
- 多 Agent 使用同一 provider 时的独立审批队列。

## Phase 6：安全、稳定性和可运维性

### 本地安全

- Broker 永远默认只绑定 loopback。
- Capability token 可轮换并持久化在仅当前用户可读的位置。
- Client presence 增加 adapter / client 身份，便于审计谁响应了审批。
- 未来若提供跨主机 broker，必须增加 TLS、设备配对、token 过期和撤销；不能直接暴露当前 loopback endpoint。

### 并发与故障

- 连接、resume、release 都增加幂等键或 in-flight 去重。
- 明确超时：writer acquire、handoff、provider unavailable、审批竞争。
- 客户端崩溃后按 heartbeat 清理 presence。
- Provider adapter 崩溃时不影响其他 provider 的会话。
- Broker 重启后从原生 provider 状态恢复，不依赖内存中的 thread 模板作为唯一事实。

### 可观测性

- 每个 session 显示 provider、native ID、writer、subscribers 和连接状态。
- 记录 acquire / release / handoff 结果，不记录消息正文或 token。
- Provider diagnostic 可显示“不支持 live attach”或“版本接口已变化”。
- 兼容测试按 provider CLI / app 版本运行。

## Provider 接入决策树

```text
Provider 是否有稳定原生 session ID？
  否 -> 不接入共享会话
  是
   |
   v
是否支持多客户端观察同一 session？
  是 -> 是否允许一个合法 writer 复用多个订阅？
           是 -> Level A：Live shared
           否 -> 不宣称共享发送
  否
   |
   v
是否支持关闭/释放旧 writer 后可靠 resume？
  是 -> Level B：Controlled handoff
  否 -> Level C/D：只发现历史或仅镜像
```

## 测试金字塔

### 单元测试

- session key 和账号 / host / config 隔离。
- lease 状态机。
- stale client 清理。
- capability negotiation。
- approval first-winner 与迟到响应。
- 降级模式 UI 映射。

### Provider adapter 合约测试

至少验证：

- 任一端创建，另一端看到同一个 native ID。
- 任一端发送输入，另一端收到实时事件。
- 第二个客户端加入不触发 writer 锁错误。
- 活跃 turn 输入符合 provider 规则。
- 审批只生效一次，并记录获胜端。
- 一个客户端断开不影响另一个。
- 最后一个客户端退出后释放 writer。
- 再次加入能够重新 acquire。
- 不产生第二份消息历史。

### 真实集成测试

- Codex daemon + bridge + Desktop-like WebSocket client。
- 终端 Codex PTY client。
- Paseo host/relay 场景。
- Provider CLI / app 升级兼容测试。
- macOS LaunchAgent 重启、机器重启、Desktop 晚加入。

## 非目标

- 不替代 Paseo 的 Agent provider 系统。
- 不实现 Codex Remote Control 或 Claude Remote Control。
- 不维护第二份聊天数据库。
- 不绕过 provider 的单 writer 保护。
- 不把“只读镜像”宣传为共享接力。
- 不默认把 broker 暴露到局域网或公网。
- 不把不同 Agent 自动合并为同一会话。

## 近期执行顺序

1. 固定客户端支持矩阵和本说明中的能力等级。
2. 硬化终端 Codex CLI 启动器的交互式 PTY 测试和版本兼容。
3. 为第二个候选 provider 实现 adapter、独立 transport 和 capability manifest。
4. 保持现有 Codex 多客户端、core、Codex adapter 和 CLI adapter 测试持续通过。
5. 完成 Claude Code attach 能力调研，并据实选择 Level A 或 Level B。
6. 在至少两个 provider 稳定后，再建设工作区多 Agent 管理。
