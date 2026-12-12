# Step Workspace 技术设计

| 项目 | 内容 |
| --- | --- |
| 状态 | Draft v0.1 |
| 更新日期 | 2026-11-30 |
| 对应 PRD | [PRD.md](PRD.md) |
| StepCode 基线 | `17f98e9a`，内部包版本 `0.84.4` |
| 目标读者 | 架构、后端、前端、Agent 运行时、QA、SRE |

## 1. 技术目标

1. 在不修改 StepCode Agent Loop 的前提下，构建独立 Workspace Host。
2. 让 Main Agent 自主完成目标分析、任务拆解、动态新建子任务、派发、监控、重规划和验收。
3. 将 Task、Session、Context Packet、Artifact、Decision、Issue、Branch 变成持久化产品对象。
4. 通过 Web 画布实时展示 Main Agent 的执行状态。
5. 保证执行过程可恢复、可审计、可限流、可取消。
6. 保证 Workspace 不绕过 StepCode 的权限、项目信任和工具执行边界。

## 2. 非技术目标

- 不实现新的 Agent Loop。
- 不实现新的模型 Provider 或工具运行时。
- 不把 Web 前端变成任务状态权威。
- 不在 MVP 中实现多人实时协同编辑。
- 不依赖 StepCode 内部 `dist` 文件布局。
- 不把静态 Demo 当作生产实现。

## 3. 已核实的 StepCode 能力与约束

### 3.1 RPC 模式

- 启动方式：`step --mode rpc --include-live-events`。
- 传输：stdin/stdout 严格 JSONL，LF 为唯一记录分隔符。
- 命令：`prompt`、`steer`、`follow_up`、`abort`、`get_state`、`get_messages`、`get_entries`、`get_tree`、`new_session`、`switch_session`、`fork` 等。
- 事件：`agent_start`、`agent_end`、`agent_settled`、`message_*`、`tool_execution_*`、`compaction_*`、`queue_update` 等。
- `message_update` 和 `tool_execution_update` 是实时帧，只有 `--include-live-events` 才输出。
- `agent_settled` 才表示重试、压缩恢复和队列续跑全部结束；`agent_end` 不代表最终完成。
- `extension_ui_request` / `extension_ui_response` 可承载选择、确认、输入等 Host UI 交互。
- `--plan-review-surface` 表示 RPC Client 能绘制计划审批并收集决策。

### 3.2 SDK stdio

- 启动方式：`step --sdk-stdio`。
- 协议：`step-agent-sdk` v1。
- 帧格式：4 字节大端长度前缀 + JSON payload，最大 8 MiB。
- 支持查询、流式输入、权限回调、SDK 工具、hooks 和 Session 能力。
- 功能更完整，但集成和协议维护成本高于 RPC。

### 3.3 SDK 与 contracts

- `@step-harness/coding-agent` 提供 `createAgentSession()`、`AgentSession`、`AgentSessionRuntime`、`ModelRuntime`、`SessionManager` 等公开 API。
- `@step-harness/contracts` 提供 in-process handle、approval、host event 和 wire 类型，运行时依赖为空。
- Session 替换 API 属于 `AgentSessionRuntime`，不是 `AgentSession`。
- Session JSONL v3 是树结构；`custom` 不进入模型上下文，`custom_message` 进入模型上下文。

### 3.4 权限与安全

- StepCode 没有内置沙箱，工具以启动进程的操作系统权限运行。
- 项目信任只控制项目资源加载，不是安全沙箱。
- 工具权限由 StepCode 的 `tool_call` policy 和审批通道负责；Workspace 只呈现审批，不复制决策逻辑。
- 非交互模式不会弹出信任 prompt；Host 必须显式传递项目信任策略。
- 当前子 Agent fan-out 为一层，子进程通过 `STEPCODE_SUBAGENT_CHILD=1` 和 `STEP_DISABLE_WORKFLOW/CRON/GOAL=1` 关闭递归编排。

## 4. 总体架构

```mermaid
flowchart LR
    U[用户] --> W[Web App]
    W -->|REST + WebSocket| API[Workspace API]
    API --> WS[Workspace Service]
    API --> PS[Plan Service]
    API --> OS[Orchestrator]
    API --> CS[Context Service]
    API --> AS[Artifact Service]
    API --> HS[Human Input Service]
    OS --> HR[Harness Registry]
    HR --> AD[StepCode Adapter]
    HR --> OC[OpenCode Adapter]
    AD -->|RPC JSONL| MAIN[Main Control Session]
    AD -->|RPC JSONL| CHILD[Child Sessions]
    OC -->|HTTP + SSE| OCS[opencode serve]
    MAIN --> EXT[Workspace Extension]
    EXT -->|Local Control Channel| OS
    WS --> DB[(Workspace DB)]
    PS --> DB
    OS --> DB
    CS --> DB
    AS --> OBJ[(Artifact Store)]
    DB --> EV[(Event Log)]
```

### 4.1 部署形态

MVP 支持两种形态：

1. **Local Mode**：Workspace Backend 与 StepCode 在同一台机器，StepCode 使用用户现有 `~/.stepcode` 配置和凭据。
2. **Server Mode**：Workspace Backend 运行在服务器，StepCode Worker 运行在隔离 Worker 或容器中，Workspace DB 和 Artifact Store 集中管理。

两种形态共享同一套领域模型和 Harness 接口。

## 5. 组件职责

| 组件 | 职责 | 不负责 |
| --- | --- | --- |
| Web App | 画布、Inspector、Session、人工请求、目标输入 | 任务状态权威、权限判断 |
| API Gateway | 认证、校验、限流、REST/WebSocket | 编排逻辑 |
| Workspace Service | Workspace、Goal、成员、生命周期 | Agent 执行 |
| Plan Service | Plan Version、Task Graph、依赖、关键路径 | 模型调用 |
| Orchestrator | Ready 队列、并发、预算、取消、重试、重规划 | 工具权限策略 |
| Harness Registry / Adapter | 引擎选择、协议转换、事件归一化、Session 生命周期 | 产品任务语义 |
| Workspace Extension | 向 Main Agent 暴露 Host 工具 | 持久化任务图 |
| Context Service | Context Packet、Decision、假设、引用 | 完整 transcript 共享 |
| Artifact Service | 产物登记、版本、哈希、访问、过期 | 文件内容语义 |
| Human Input Service | 请求、回答、过期、Decision 转换 | 自动替用户做业务决策 |
| Policy Service | 自治级别、风险、审批、预算边界 | StepCode 工具策略 |
| Event Service | 事件存储、推送、重放、审计 | 会话内容存储 |

## 6. 执行引擎集成策略

### 6.1 MVP：RPC 子进程

每个 Main/Child Session 对应一个 StepCode 子进程：

```bash
step --mode rpc --include-live-events --cwd <workspace-root> [options]
```

StepCode Adapter（`packages/harness/src/stepcode`）负责：

- 启动和停止进程。
- 严格 JSONL 编解码。
- 请求 ID 关联。
- 事件订阅和重放。
- Session 状态恢复。
- 进程崩溃检测。
- stderr 诊断隔离。
- 超时、取消和优雅退出。
- 把 `message_end` / `tool_execution_*` / `agent_settled` / `session_failed` 归一化为 `HarnessEvent`。

不得使用通用 `readline` 解析 RPC，因为 `U+2028`/`U+2029` 可能出现在 JSON 字符串中。

### 6.2 Main Agent 的 Workspace 扩展

Main Agent 需要调用 Workspace 工具。MVP 通过显式扩展加载：

```bash
step --mode rpc --include-live-events -e /path/to/workspace-extension.ts
```

扩展注册：

```text
workspace_inspect
workspace_create_task
workspace_update_task
workspace_add_dependency
workspace_dispatch_session
workspace_send_context
workspace_create_issue
workspace_create_branch
workspace_request_human_input
workspace_mark_artifact
workspace_replan
workspace_verify_completion
```

扩展与 Backend 通过本地控制通道通信：

- Local Mode：Unix domain socket 或 localhost HTTP + 一次性 token。
- Server Mode：Worker 通过 mTLS 或签名 HTTP 连接 Backend。
- 通道只传递结构化 JSON，不传递 Provider 凭据。
- 每次请求携带 `workspaceId`、`agentRunId`、`idempotencyKey`。

### 6.3 Child Session

Child Session 由 Workspace Orchestrator 启动，不加载 Workspace 扩展，并设置：

```text
STEPCODE_SUBAGENT_CHILD=1
STEP_DISABLE_WORKFLOW=1
STEP_DISABLE_CRON=1
STEP_DISABLE_GOAL=1
```

Child 只接收 Task Brief 和 Context Packet，通过结构化 Task Result 返回产物和问题。

### 6.4 P1：SDK stdio

当需要更强的权限回调、SDK 工具、hooks 和流式输入协商时，切换到 `step --sdk-stdio`。Adapter 接口不变，只替换传输实现。

### 6.5 P2：In-process SDK

单机部署可直接使用 `@step-harness/coding-agent`，减少进程开销。但该模式耦合更高，只作为可选优化，不改变领域模型。

### 6.6 OpenCode：HTTP + SSE

`OpenCodeAdapter`（`packages/harness/src/opencode.ts`）连接已经在运行的 `opencode serve` 实例，不引入 SDK 依赖，也不为每个回合启动子进程。

- 创建会话：`POST /api/session`，body 包含 `location: { directory }` 和可选 `model: { providerID, id }`，返回 `{ data: Session.Info }`。
- 恢复会话：`GET /api/session/{id}`，校验返回 Session 的 `location.directory` 与 Workspace 根目录一致；不调用创建接口，缺失 Session 直接失败。
- 驱动回合：`POST /api/session/{id}/prompt`，body 为 `{ text }`。V2 立即返回 `{ data: Session.Inbox.User }`，回合结束由 SSE 的 `session.execution.*` 事件通知。
- 模型切换：`POST /api/session/{id}/model`，body 为 `{ model: { providerID, id } }`；恢复会话时只有调用方显式选择模型才覆盖原生模型。
- 事件流：`GET /api/event`，按 `\n\n` 切帧并读取 `data:` 行。`session.text.ended` 发出完整助手文本；工具输入、调用和结束事件按工具 ID 去重并映射为 `tool_start` / `tool_end`。
- 失败：`session.execution.failed` 发 `failed`，不回退为 `settled`；`session.execution.succeeded` / `session.execution.interrupted` 发 `settled`。
- 权限：`permission.asked` 触发 `POST /api/session/{id}/permission/{requestID}/reply`，`OPENCODE_PERMISSION_MODE=allow` 回 `once`，默认 `deny` 回 `reject`；Desktop 插件模式不经过 Adapter，继续使用 OpenCode 原生权限确认。
- 中止：`POST /api/session/{id}/interrupt?resume=false`。
- 健康检查：`GET /api/config`。
- 历史导入：独立 Host 配置 `OPENCODE_SERVER_URL` 时，通过 `GET /api/session?directory=...` 与 `GET /api/session/{id}/message` 读取原生历史，避免依赖 OpenCode 私有 SQLite Schema；旧只读 SQLite 快照仅在 V2 API 不可用时回退。
- 认证：`OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD` 存在时，Adapter 与历史导入客户端统一发送 Basic Auth。

引擎选择由 `WORKSPACE_HARNESS` 决定，节点通过 `CanvasNode.harness` 记住自己的引擎，因此一个 Workspace 内可以混用两种引擎；未注册的引擎直接报错，不静默回退。

## 7. Main Agent 控制面设计

### 7.1 控制会话

每个 Workspace 一个 Main Control Session：

- 持久化 StepCode Session。
- 接收 Goal Brief 和用户 Intent。
- 调用 Workspace 工具维护任务图。
- 读取结构化状态，而不是直接查询数据库。
- 通过 Task Result 和 Event 做决策。

### 7.2 工具调用原则

- Main Agent 不直接写数据库。
- Main Agent 不直接启动子进程。
- Main Agent 不直接读取 Provider 凭据。
- 所有状态变更通过 Workspace 工具，工具负责校验、权限、幂等和事件写入。
- 工具返回当前 Plan Version、受影响任务和下一步建议。

### 7.3 Main Agent 输入

Main Agent 接收三类输入：

1. **Goal Context**：目标、约束、预算、验收。
2. **Workspace Snapshot**：任务图、产物、Decision、Issue、人工请求。
3. **Event Delta**：任务状态、Session 事件、产物变化、阻塞和失败。

完整 transcript 不默认进入 Main Agent 上下文。

### 7.4 Main Agent 输出

- Plan 创建或更新。
- Task 创建或更新。
- Session 派发请求。
- Context Packet 更新。
- Issue/Branch 创建。
- Human Input Request。
- 验证和完成决策。

## 8. 核心执行时序

```mermaid
sequenceDiagram
    participant U as 用户
    participant W as Web App
    participant H as Workspace Host
    participant M as Main Agent
    participant S as StepCode Child

    U->>W: 提交 Goal Brief
    W->>H: create workspace + start goal
    H->>M: 启动 Main Control Session
    M->>H: workspace_inspect
    M->>H: workspace_create_plan + tasks
    H-->>W: plan.created / task.created
    M->>H: workspace_dispatch_session(taskA)
    H->>S: 启动 RPC Session
    S-->>H: agent_start / message_update / tool_execution_*
    H-->>W: WebSocket events
    S-->>H: agent_settled + Task Result
    M->>H: workspace_create_issue + branch
    M->>H: workspace_request_human_input
    H-->>W: human_input.requested
    U->>W: 回答决策
    W->>H: answer request
    H->>M: Decision + Plan v2
    M->>H: dispatch / replan
    S-->>H: 最终产物与证据
    M->>H: workspace_verify_completion
    H-->>W: workspace.completed
```

## 9. 状态所有权与一致性

| 状态 | 权威来源 |
| --- | --- |
| Goal、Task Graph、Plan Version | Workspace DB |
| Task 生命周期 | Workspace DB + Event |
| Session 运行状态 | StepCode RPC 事件 |
| 消息与工具轨迹 | StepCode Session JSONL |
| Context Packet | Workspace DB |
| Artifact 元数据 | Workspace DB |
| Artifact 内容 | Artifact Store / 项目仓库 |
| Decision | Workspace DB + Event |
| 人工请求 | Workspace DB |
| 权限决策 | StepCode permission runtime |

一致性规则：

- UI 只发送 Intent，不直接修改 Task 状态。
- Adapter 将 StepCode 事件转换为 Workspace Event。
- Orchestrator 是唯一允许将 Task 从 Ready 推进到 Running 的组件。
- 所有写操作携带 `workspaceId`、`expectedVersion` 和 `idempotencyKey`。
- Event 追加写入，Snapshot 用于加速读取。
- 迟到事件必须携带 `sessionId`、`runId`、`planVersion`，过期事件不得更新新状态。

## 10. 动态新建子任务

Main Agent 在每个关键执行节点调用 `workspace_create_task` 前，工具服务执行以下校验：

1. Task Brief 是否有明确输出和验收标准。
2. 是否与现有 Task 重复。
3. 是否能减少阻塞、冲突或上下文膨胀。
4. 是否在预算、并发和风险边界内。
5. 父任务、依赖和产物归属是否明确。

工具返回：

- `created`：已创建并进入 Planned。
- `needs_confirmation`：需要人工确认范围、预算或风险。
- `rejected`：重复、越界、无独立产出或依赖成环。
- `merged`：建议合并到现有任务。

创建后自动生成 Plan Version 和 Event，画布无需刷新即可显示新节点。

## 11. 上下文与产物设计

### 11.1 Context Packet

Context Packet 是显式、版本化的任务输入：

```text
id
version
workspaceId
taskId
goalRefs
projectRefs
artifactRefs
decisionRefs
constraints
assumptions
snippets
createdAt
```

约束：

- 不内联大文件，只存 Artifact 引用和摘要。
- 不包含密钥和完整敏感数据。
- 版本变化时，消费者任务标记 Stale。
- Main Agent 可以读取 Packet，但不能绕过权限读取原始 Artifact。

### 11.2 Artifact

Artifact 元数据与内容分离：

```text
id
workspaceId
producerTaskId
type
uri
version
hash
schema
summary
sensitivity
createdAt
expiresAt
```

内容存储优先顺序：

1. 项目仓库文件。
2. Workspace 本地 Artifact Store。
3. S3 兼容对象存储。

Artifact 版本不可变；新内容创建新版本。

### 11.3 Decision

Decision 是共享事实：

```text
id
statement
rationale
source
affectedTaskIds
artifactRefs
createdAt
```

Decision 可以来自 Main Agent、用户或 Review Task。高风险 Decision 必须记录人工来源。

## 12. 可靠性、取消与恢复

### 12.1 Session 生命周期

```text
Starting → Ready → Running → Settled → Closed
              ↓          ↓
           Failed     Canceled
```

- `agent_settled` 是 Session 运行结束边界。
- Adapter 关闭进程前必须等待 owned work 或强制终止并记录原因。
- 取消必须传播到模型请求、工具进程、重试等待和压缩。
- 进程退出后，未完成任务进入 Failed 或 Waiting，不自动无限重启。

### 12.2 Checkpoint

Checkpoint 包含：

- Plan Version。
- Task 状态。
- SessionRef。
- Artifact 版本。
- 待处理人工请求。
- 预算和并发计数。

恢复时：

1. 读取最新 Checkpoint 和 Event。
2. 重建 Snapshot。
3. 对 Running Session 执行 health check。
4. 存活 Session 重新订阅；失效 Session 标记 Failed。
5. Orchestrator 重新计算 Ready 队列。

### 12.3 幂等与重试

- 所有 Workspace 工具和 REST 写操作支持 `idempotencyKey`。
- StepCode `prompt` 接受不等于执行成功；最终结果看 `agent_settled`。
- 有副作用的工具调用不能在结果未知时自动重试。
- 只读、幂等操作可使用有界重试。
- 重试必须保留原 Session 和 Task 记录，创建新的 Attempt。

## 13. 安全与权限

### 13.1 双层策略

1. **Workspace Policy**：自治级别、任务范围、预算、允许的 Workspace 路径、外部动作。
2. **StepCode Permission**：具体工具调用、危险命令、项目信任和审批。

两层均通过才执行。

### 13.2 凭据

- Provider 凭据只由 StepCode 持有。
- Workspace Backend 不读取、不记录、不向前端返回密钥。
- Worker 通过最小权限环境访问所需凭据。
- 控制通道使用短期 token 或 mTLS。

### 13.3 项目信任

- RPC 模式不会弹信任 prompt。
- Host 必须根据 Workspace Policy 显式选择 `--approve` / `--no-approve` 或配置 `defaultProjectTrust`。
- 不可信仓库默认在隔离 Worker 中运行。

### 13.4 文件与网络

- Workspace Root 是默认允许访问边界。
- 越界路径必须通过 Policy 审批。
- Server Mode 使用容器或 VM 隔离，不把 StepCode 的项目信任当沙箱。

## 14. 可观测性

### 14.1 事件

记录：

- Plan 创建和重规划。
- Task 状态转换。
- Session 启动、停止、失败。
- Tool 调用开始、结束、错误。
- Artifact 创建、版本、过期。
- Human Input 请求、回答、超时。
- 预算和并发阈值。

### 14.2 指标

- Goal 到首个 Plan 的延迟。
- Ready 队列长度。
- 并行任务数。
- Task 成功率。
- 人工请求次数和等待时长。
- Token、成本和预算使用。
- Session 崩溃率。
- Event 积压和 WebSocket 延迟。

### 14.3 日志

- stderr 与协议 stdout 分离。
- 日志不记录完整 prompt、密钥和敏感 Artifact。
- 每个日志携带 `workspaceId`、`taskId`、`sessionId`、`runId`、`planVersion`。

## 15. 扩展性与性能

### 15.1 单 Workspace 目标

- 50 个 Task Node。
- 100 个 Session 记录。
- 20 个并发 Running Session。
- 10 万条 Event。
- Artifact 元数据千级，内容按对象存储扩展。

### 15.2 扩展路径

- Orchestrator 从单进程拆为 Worker Pool。
- Event 推送从内存 Pub/Sub 迁到 Redis Streams 或 NATS。
- DB 从 SQLite 迁到 PostgreSQL。
- Artifact 从本地目录迁到 S3。
- Harness 增加引擎实现（当前已支持 StepCode RPC 与 OpenCode HTTP）。

## 16. 技术选型建议

| 层 | MVP | 生产扩展 |
| --- | --- | --- |
| Web | React + TypeScript + Vite + React Flow | 同上，增加虚拟列表和协作层 |
| Backend | Node.js + TypeScript + Fastify | NestJS 或模块化 Fastify |
| DB | SQLite | PostgreSQL |
| Queue | 数据库任务表 | Redis/BullMQ 或 NATS |
| Event | 追加式 Event 表 + WebSocket | Event 表 + Redis Streams |
| Artifact | 本地文件目录 | S3 兼容存储 |
| Harness | StepCode RPC JSONL（默认）+ OpenCode HTTP/SSE | 增加 SDK stdio 与 in-process 实现 |
| 部署 | Docker Compose | Kubernetes / Worker Pool |
| 测试 | Vitest + Playwright + faux provider | 同上 + 契约测试 + 故障注入 |

## 17. 关键风险

| 风险 | 对策 |
| --- | --- |
| Main Agent 工具与 Host 状态不一致 | 所有工具走 Host，幂等 + expectedVersion |
| 引擎事件语义差异 | `HarnessEvent` 归一化 + 适配层单测，运行时只消费归一化事件 |
| 子进程泄漏 | 进程注册表、优雅退出、超时强杀 |
| 动态任务过多 | 复杂度评估、预算、并发、创建理由 |
| 上下文膨胀 | Context Packet、Artifact 引用、按需读取 |
| 人工请求过多 | 风险分级、批量请求、推荐选项 |
| 项目权限被绕过 | 双层 Policy + StepCode permission |
| 事件乱序或迟到 | sequence、runId、planVersion、幂等投影 |
| 引擎版本漂移（HTTP/SSE 契约变化） | 适配层集中处理，健康检查暴露故障，不扩散到运行时 |
| Artifact 变化导致下游错误 | 不可变版本 + Stale 传播 |

## 18. 参考

- [PRD.md](PRD.md)
- [PROTOCOLS.md](PROTOCOLS.md)
- [DATA_MODEL.md](DATA_MODEL.md)
- [WORKSPACE_RUNTIME.md](WORKSPACE_RUNTIME.md)
- [FRONTEND.md](FRONTEND.md)
- [DEPLOYMENT.md](DEPLOYMENT.md)
- [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)
- StepCode：`packages/coding-agent/docs/rpc.md`
- StepCode：`packages/coding-agent/docs/sdk.md`
- StepCode：`packages/coding-agent/docs/session-format.md`
- StepCode：`packages/coding-agent/docs/security.md`
- StepCode：`packages/contracts/src/`

