# Step Workspace

[中文](README.md) | [English](README.en.md)

Step Workspace 是一个与 StepCode 解耦的 Agent-native 会话画布。

一个节点就是一个 Session。你可以新建根会话，也可以从任意会话手动或自动派生子会话；子会话会自动 handoff 父节点的关键上下文。

## 为什么需要 Step Workspace

**复杂任务对单个 Agent 的上下文压力很大。** 当对话、工具输出和中间结果不断累积，关键约束容易被淹没，Agent 更容易遗忘目标、重复探索、扩大错误，整体效果会明显下降。

Step Workspace 通过会话树把复杂任务自动拆解为多个聚焦的子任务：

- **自动拆解任务**：主 Agent 识别独立工作后，直接派生子会话，不需要用户手动整理任务图。
- **控制上下文长度**：每个子会话只接收完成任务所需的上下文与父会话进展快照，避免无限堆叠历史。
- **让工作更顺畅**：子任务独立推进、结果自动回传，主 Agent 可以专注于决策、整合和验收。
- **保留关键进展**：父子会话通过 handoff 摘要连接，既减少冗余，也降低上下文丢失风险。
- **随时人工介入**：可以在画布上查看、停止、归档、追问或手动派生会话。

默认产品不再自动构建 Workflow，也不要求用户等待复杂任务图生成；复杂任务由 Agent 在执行过程中按需拆解。

## 产品边界

- **StepCode / OpenCode**：Agent 执行引擎，负责模型调用、会话、工具、权限和会话持久化。
- **Step Workspace**：Workspace Host，负责会话树、上下文编排、画布位置、归档、标签和实时状态投影。
- **Main Agent**：Workspace 的控制会话，负责规划、派发、监控、重规划和验收；Courier 等编排器仍负责多 Agent 调度。
- **OpenCode V2 插件**：通过 Plugin RPC 暴露 Workspace 能力，Desktop 侧栏与 Web 画布共享同一份插件状态。

## 文档

### 产品与架构

- [当前产品方向：会话树画布](docs/SESSION_CANVAS.md)
- [完整 PRD（含历史 Workflow 设计）](docs/PRD.md)
- [总体技术设计](docs/TECHNICAL_DESIGN.md)
- [协议设计](docs/PROTOCOLS.md)
- [数据模型](docs/DATA_MODEL.md)
- [Workspace 运行时](docs/WORKSPACE_RUNTIME.md)
- [前端技术方案](docs/FRONTEND.md)
- [部署与运维](docs/DEPLOYMENT.md)
- [实施计划](docs/IMPLEMENTATION_PLAN.md)
- [验证记录](docs/VERIFICATION.md)
- [Agent 项目指南](AGENTS.md)

### 架构决策记录

- [ADR-001：独立 Workspace Host](docs/adr/ADR-001-decoupled-workspace-host.md)
- [ADR-002：RPC 优先](docs/adr/ADR-002-rpc-first.md)
- [ADR-003：Host 统一 fan-out](docs/adr/ADR-003-host-owned-fanout.md)
- [ADR-004：Event Log + Snapshot](docs/adr/ADR-004-event-log-with-snapshots.md)
- [ADR-005：显式 Context 与 Artifact](docs/adr/ADR-005-explicit-context-and-artifacts.md)
- [ADR-006：Main Agent 与 Host 职责边界](docs/adr/ADR-006-main-agent-control-plane.md)

## 运行初版

需要 Node.js `>=22.19.0` 和 pnpm `9.15.9`。

```bash
corepack pnpm install --ignore-scripts
corepack pnpm dev
```

- Web 画布：http://localhost:5173
- Workspace API：http://localhost:8787
- WebSocket：`ws://localhost:8787/ws`

默认使用真实 StepCode Session：新建节点后直接执行提示词，不经过 Planner 或 Workflow。子节点自动继承父节点上下文，Agent 也可以通过结构化结果请求派生子节点。

运行前确保 `step` 已登录可用。可选环境变量：

```bash
STEPCODE_BINARY=/path/to/step
WORKSPACE_RUN_TIMEOUT_MS=1800000  # 无事件超时，默认 30 分钟；0 表示不超时
WORKSPACE_AGENT_MODE=simulated     # 旧 Workflow 模拟器，仅测试使用
```

未设置 `STEPCODE_BINARY` 时，API 会先按 `PATH` 查找 `step`，再回退到 `~/.stepcode/bin/step`。

默认操作流程：创建 Workspace → 新建会话 → 查看结果 → 按需新建子会话。

新建会话时可以在 **StepCode / OpenCode** 之间选择执行引擎；子会话默认继承父会话引擎，也可手动切换。独立 Host 模式通过 OpenCode V2 API 导入历史会话并保留原生 `sessionId`，继续对话时重新附着原会话，不会新建替代会话或重复注入已由 OpenCode 保存的历史。OpenCode 插件模式仅提供 OpenCode 引擎，并直接使用原生 Session 续聊。

## OpenCode V2 插件模式

该模式把 Step Workspace 直接接入 OpenCode 2.5.0：OpenCode Session 是会话与执行状态的权威来源，插件只保存 Workspace 元数据、画布位置、归档和事件历史。Web 与 Desktop 共用插件 RPC，不直接读取 `opencode.db`，也不重复实现 Agent Loop。

### 启动

```bash
corepack pnpm install --ignore-scripts
corepack pnpm build

# 本机 8787 已被旧服务占用时使用 8788；一般情况下可省略 PORT。
PORT=8788 WORKSPACE_BACKEND=opencode corepack pnpm --filter @step-workspace/server start
```

- Web 画布：http://127.0.0.1:8788
- Workspace BFF：`http://127.0.0.1:8788/api/*`
- WebSocket：`ws://127.0.0.1:8788/ws`
- OpenCode Plugin RPC：`step-workspace.*`

在全局 `~/.config/opencode/opencode.json` 的 `plugins` 中追加本地插件，保留已有插件和凭据配置：

```json
{
  "package": "/home/developer/step-workspace/packages/opencode-plugin",
  "options": {
    "workspaceUrl": "http://127.0.0.1:8788"
  }
}
```

配置保存后 OpenCode 会热加载插件；GUI bundle 变更也会自动重载 Desktop 插件。服务端代码变更较多时，在 OpenCode 中执行 `/reload`，不需要重启服务。

### Desktop 入口

- 命令面板执行 **Open Step Workspace**。
- 在任意 Session 的侧栏 **+** 菜单打开 **Step Workspace**。
- 侧栏展示当前项目的 Workspace、完整 Session 树、运行状态和消息摘要；点击节点打开原生 OpenCode Session。
- 侧栏可内嵌完整 Web 工作台，也可在系统浏览器打开。

插件模式使用 OpenCode 原生权限确认。BFF 持有服务发现与 Basic Auth 信息，浏览器只访问本地 BFF。Workspace 插件状态保存在 OpenCode Plugin Storage 中；原生 Session 历史通过 `client.message.list({ sessionID })` 读取。

独立 Host 模式下，StepCode 的 `confirm`、`select`、`input`、`editor` 对话框会显示在 Web 和 Desktop 内嵌工作台的审批卡片中；用户明确选择后才会把应答发回引擎。超时、取消或停止会话默认拒绝，不会自动允许高风险操作。超时时间由 `WORKSPACE_APPROVAL_TIMEOUT_MS` 控制，默认 5 分钟。Desktop 插件模式的 OpenCode 权限确认沿用 OpenCode 原生流程；独立 Host 的 OpenCode 权限请求默认拒绝，只有显式设置 `OPENCODE_PERMISSION_MODE=allow` 才会自动允许。

会话标题：在 Inspector 中点击标题旁的 ✎ 或双击标题即可手动修改（Enter 保存，Esc 取消）。新会话首个回合完成后，Agent 返回的 `title` 会自动替换默认的提示词标题；手动改名优先，导入会话保留来源标题。

独立 Host 模式下，Workspace、会话节点和事件会持久化到：

```text
~/.step-workspace/workspaces.sqlite
```

存储使用 SQLite WAL：每个事件只追加一条记录，每 100 个事件写一次紧凑快照，避免逐事件全量重写 JSON。首次启动检测到旧的 `workspaces.json` 时会自动迁移，原 JSON 保留作为备份。后端重启后会自动恢复；StepCode 子进程本身不跨重启保活，恢复后继续聊天会基于节点历史重新建立会话。OpenCode 插件模式改用 OpenCode Plugin Storage，原生 Session 由 OpenCode 持久化。

常用命令：

```bash
corepack pnpm check        # 类型检查、测试、构建
corepack pnpm typecheck    # 全仓库类型检查
corepack pnpm test         # 全仓库测试
corepack pnpm build        # 全仓库构建
```

## 日志与排查

前台启动会直接输出日志。需要落盘时使用：

```bash
corepack pnpm --filter @step-workspace/server dev:logged
corepack pnpm --filter @step-workspace/web dev:logged
```

日志文件：

- 后端：`.tmp/server.log`
- 前端：`.tmp/web.log`

Workspace 领域事件也可以直接查询：

```bash
curl http://localhost:8787/api/workspaces/<workspace-id>/events?after=0
```

如果任务提交后没反应，先看 Workspace 是否进入 `failed`，再看 `.tmp/server.log` 中的 `app.log.error` 输出。

## 交互 Demo

打开 [demo/index.html](demo/index.html) 即可试用。该文件自包含，不需要安装依赖或启动服务。

Demo 会模拟：

1. Main Agent 根据数仓目标生成任务图。
2. ODS 与 DWD 等任务按依赖自动执行。
3. DWD 发现重复主键，Main Agent 动态判断需要独立修复子任务，并创建 Issue / Fix Branch。
4. Main Agent 请求人工确认数据口径。
5. 用户回答后生成 Plan v2，重跑受影响任务并完成交付。

操作说明：

- 点击节点查看 Context、Session、Artifact 和 Activity。
- 点击“运行 Demo”开始完整时间线。
- 执行过程中可以暂停、继续或重置。
- 人工决策弹窗可以选择推荐方案或其他选项。
- 左下角筛选器和画布右上角缩放按钮可用于观察任务图。

Demo 仅使用本地模拟数据，不连接真实 StepCode、模型、账号或用户会话。

## 当前状态

已实现可运行的 MVP：

- `packages/contracts`：共享领域类型、Event 和 API 契约
- `packages/harness`：执行引擎适配层。StepCode 走 RPC/JSONL，OpenCode 走 HTTP + SSE，上层只消费归一化事件
- `packages/opencode-plugin`：OpenCode V2 Server/GUI/RPC 插件、Workspace Storage、Session 树运行时、Desktop 侧栏与内嵌视图
- `apps/server`：Fastify REST/WebSocket BFF、Workspace 仓库、会话树运行时、父子 Session handoff、Agent 自动派生
- `apps/web`：React + React Flow 会话画布、新建根/子会话、节点 Inspector、工具调用明细、审批卡片和实时事件同步
- StepCode 审批：`extension_ui_request/response` 桥接、Web/Desktop 应答、超时默认拒绝
- 独立 Host 持久化：SQLite WAL 增量事件写入、周期快照和旧 JSON 自动迁移
- 引擎选择：`WORKSPACE_HARNESS=stepcode|opencode`（默认 `stepcode`）；OpenCode 另需 `OPENCODE_SERVER_URL`、可选 `OPENCODE_MODEL`、`OPENCODE_PERMISSION_MODE=allow|deny`（默认 `deny`）；密码保护的服务可配 `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD`
- OpenCode 插件模式：`WORKSPACE_BACKEND=opencode`，通过 `step-workspace.*` RPC 访问原生 Session
- 会话树自动派生与手动子会话已通过回归测试
- 会话标题支持手动重命名和 Agent 自动总结，手动标题不会被覆盖
- 真实 OpenCode RPC、消息历史、事件回放、BFF、WebSocket 和 Web 画布已通过联调
- Desktop 侧栏已实现 Workspace 选择、Session 树、实时状态、原生 Session 跳转和 Web 内嵌

当前限制：

- 独立 Host 模式使用本地 SQLite；插件模式使用 OpenCode Plugin Storage。
- 原生 Session 由 OpenCode 持久化；插件不直接读写 `opencode.db`。
- 真实 Agent 会使用本机 OpenCode / StepCode 凭据并消耗模型 Token。
- 插件模式暂不支持导入 Claude Code 会话；独立 Host 模式仍支持双来源导入。
- 尚未实现 PostgreSQL、完整预算调度和多人协作。
- Web 构建有约 515 kB 主 chunk 警告，不影响运行。
