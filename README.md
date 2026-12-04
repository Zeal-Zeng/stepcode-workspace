# Step Workspace

Step Workspace 是一个与 StepCode 解耦的 Agent-native 会话画布。

一个节点就是一个 Session。你可以新建根会话，也可以从任意会话手动或自动派生子会话；子会话会自动 handoff 父节点的关键上下文。

默认产品不再自动构建 Workflow，也不要求用户等待复杂任务图生成。

## 产品边界

- **StepCode**：Agent 执行引擎，负责模型调用、会话、工具、权限和会话持久化。
- **Step Workspace**：Workspace Host，负责目标、任务图、上下文编排、产物、依赖、人工输入和 Web 画布。
- **Main Agent**：Workspace 的控制会话，负责规划、派发、监控、重规划和验收。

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
pnpm install --ignore-scripts
pnpm dev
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

会话标题：在 Inspector 中点击标题旁的 ✎ 或双击标题即可手动修改（Enter 保存，Esc 取消）。新会话首个回合完成后，Agent 返回的 `title` 会自动替换默认的提示词标题；手动改名优先，导入会话保留来源标题。

Workspace、会话节点和事件会持久化到：

```text
~/.step-workspace/workspaces.json
```

后端重启后会自动恢复。StepCode 子进程本身不跨重启保活；恢复后继续聊天会基于节点历史重新建立会话。

常用命令：

```bash
pnpm check        # 类型检查、测试、构建
pnpm typecheck    # 全仓库类型检查
pnpm test         # 全仓库测试
pnpm build        # 全仓库构建
```

## 日志与排查

前台启动会直接输出日志。需要落盘时使用：

```bash
pnpm --filter @step-workspace/server dev:logged
pnpm --filter @step-workspace/web dev:logged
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
- `apps/server`：Fastify REST/WebSocket、内存 Workspace 仓库、会话树运行时、父子 Session handoff、Agent 自动派生
- `apps/web`：React + React Flow 会话画布、新建根/子会话、节点 Inspector 和实时事件同步
- 引擎选择：`WORKSPACE_HARNESS=stepcode|opencode`（默认 `stepcode`）；OpenCode 另需 `OPENCODE_SERVER_URL`、可选 `OPENCODE_MODEL`、`OPENCODE_PERMISSION_MODE=allow|deny`
- 会话树自动派生与手动子会话已通过回归测试
- 会话标题支持手动重命名和 Agent 自动总结，手动标题不会被覆盖
- 真实 StepCode 根会话和手动子会话已通过浏览器联调

当前限制：

- Workspace 元数据已持久化到本地 JSON；StepCode Session 进程不跨重启保活。
- 真实 Agent 会使用本机 StepCode 凭据并消耗模型 Token。
- 尚未实现 SQLite/PostgreSQL 持久化、完整预算调度和多人协作。
- Web 构建有约 501 kB 主 chunk 警告，不影响运行。
