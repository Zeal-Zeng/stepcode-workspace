# Step Workspace 项目探查总报告

> 核验日期：2026-12-01  
> 范围：产品文档、`apps/web`、`apps/server`、`packages/contracts`、`packages/stepcode-adapter`、现有测试及模拟模式冒烟证据。  
> 证据标记：**[事实]** 源码/文档可直接核对；**[测试]** 本次或已有自动化测试结果；**[冒烟]** 浏览器人工/自动化观察；**[推测]** 基于事实的判断，尚需验证。

## 执行摘要

- **[事实]** Step Workspace 的定位是独立于 StepCode 的 Workspace Host：用户提交 Goal，Main Agent 负责规划、监控与重规划，Host 负责任务图、上下文、产物、异常协作和审计，Web 画布只是状态投影；模型、工具和权限仍由 StepCode 承担。依据：`README.md:3-13`、`docs/PRD.md:24-40`、`AGENTS.md`。
- **[事实]** 当前仓库已形成可运行的垂直切片：Web、Fastify、Runtime、内存 Repository、RPC Adapter、模拟 Runner 和静态 Demo 均存在；模拟路径已跑通 Goal → Plan → Issue/Branch → Human Input → Plan v2 → Completed。依据：`README.md:117-133`、`apps/server/src/app.ts:63-88`、`test/smoke-simulated-2026-12-01/report.md:40-61`。
- **[测试]** 本次在仓库根目录执行 `pnpm check`：4 个工作区类型检查通过；37 项测试通过（adapter 15、web 10、server 12，contracts 无测试）；4 个工作区构建通过。Web 主 chunk 为 501.54 kB，有超过 500 kB 和 React Compiler 指令保留警告。
- **[冒烟]** 模拟模式浏览器冒烟的核心断言全部通过：创建 Workspace、提交 Goal、6 个 Task、Issue、Fix Branch、人工回答、Decision、Plan v1→v2、Branch merged、Issue resolved、6/6 Task done、8 个 Artifact、Completed、Reset。事件共 91 条；控制台错误、网络错误、HTTP 4xx/5xx、后端服务错误均为 0。依据：`test/smoke-simulated-2026-12-01/report.md:40-84`、`browser-evidence.json`。
- **[事实]** 当前不是 PRD 意义上的可恢复、可审计、受预算与权限约束的 MVP：存储仅内存、真实任务串行派发、Context/Artifact 未完整进入 Child Prompt、完成判定缺少证据门禁、Workspace Policy 未形成执行边界。依据：`apps/server/src/repository.ts:60-62`、`stepcode-main-agent-runner.ts:245-249,279-315,396-403`、`apps/server/src/app.ts:63-66`。
- **[推测]** 项目当前更适合定位为“产品契约清晰、模拟闭环已验证、真实集成待验收的单进程原型”，不宜对外宣称 MVP 已完成。README 的“已实现可运行的 MVP”和“真实 StepCode 已完成任意 Node CLI 目标”属于项目自述；当前测试包中没有对应真实 StepCode E2E 证据，需补充可复现记录。

## 项目定位

### 目标用户与核心价值

**[事实]** 用户只需提供目标、约束和验收标准，在异常时做结构化决策，并查看产物与证据；不需要手动拆任务、连依赖、复制上下文或管理每个 Session。核心价值是把长目标转化为可执行、可观察、可重规划的多任务执行过程。依据：`docs/PRD.md:42-69`。

### 产品边界

| 层 | 职责 | 不应承担的职责 |
| --- | --- | --- |
| StepCode | Agent Loop、模型 Provider、工具执行、权限、Session 与执行轨迹 | 项目级 Task Graph、Context Packet 编排、Workspace 产品状态 |
| Main Agent | 理解 Goal、评估复杂度、生成/调整 Plan、请求派发、评估 Issue、请求人工输入 | 直接写数据库、绕过 Host 启动进程、无边界递归 fan-out |
| Workspace Host | 计划版本、Task/Dependency、Context/Artifact、Issue/Branch、Human Input、Event/Snapshot、调度与治理 | 复制 Agent Loop、实现模型 Provider、绕过 StepCode 权限 |
| Web 画布 | 展示 Goal/Task/Issue/Branch/Session/Artifact/Event，提交用户 Intent | 直接修改 Task 状态或维护第二套工作流状态 |

依据：`README.md:9-13`、`docs/PRD.md:24-40`、`docs/adr/ADR-001-decoupled-workspace-host.md`、`docs/adr/ADR-006-main-agent-control-plane.md`。

### 当前形态

**[事实]** 仓库包含 4 个 TypeScript 工作区包、一个静态 Demo 和较完整的设计文档。默认服务在非测试环境选择真实 StepCode Runner；`WORKSPACE_AGENT_MODE=simulated` 或 `NODE_ENV=test` 选择模拟 Runner。依据：`package.json`、`pnpm-workspace.yaml`、`apps/server/src/app.ts:75-88`。

## 架构与模块

### 架构文字图

```text
用户 / 浏览器
  │  Goal Brief、运行/暂停/恢复、人工回答
  ▼
React Web（Vite + React Flow）
  │  REST Snapshot / Events + WebSocket
  ▼
Fastify Server
  │
  ▼
WorkspaceRuntime（领域生命周期与 Host 能力）
  │
  ├── InMemoryWorkspaceRepository（Event Log + WorkspaceView 投影）
  │
  └── AgentRunner
       ├── StepCodeMainAgentRunner（默认真实模式）
       │    └── StepCode RPC Adapter
       │         └── step --mode rpc --include-live-events 子进程
       │              └── StepCode Agent Loop / 模型 / 工具 / 权限
       └── SimulatedAgentRunner（测试/离线演示）
            └── 关键词模板 + 进程内状态推进
```

真实调用链依据：`apps/web/src/state/workspace.ts:91-170`、`apps/server/src/app.ts:63-88,109-169`、`apps/server/src/runtime.ts:136-241`、`apps/server/src/stepcode-main-agent-runner.ts:224-349`、`packages/stepcode-adapter/src/rpc.ts:56-61,324-349`。

### 模块职责

| 模块 | 主要文件 | 当前职责与状态 |
| --- | --- | --- |
| 共享契约 | `packages/contracts/src/types.ts`、`api.ts`、`events.ts` | 定义 Workspace、Task、Session、Context、Artifact、Issue、Branch、Human Input、Event、API 类型；无运行时校验测试 |
| StepCode Adapter | `packages/stepcode-adapter/src/rpc.ts`、`jsonl.ts`、`types.ts` | 严格 JSONL 编解码、RPC 子进程启动、事件订阅、超时、abort、SIGTERM/SIGKILL；15 项单测通过 |
| 服务端 API | `apps/server/src/app.ts` | REST/WS 注册、Zod 请求校验、错误映射、Runner 选择；无认证，CORS 全开放 |
| 领域运行时 | `apps/server/src/runtime.ts` | Goal、Plan、Task、Session、Context、Artifact、Issue、Branch、Human Input、Decision 的生命周期编排 |
| 仓储与投影 | `apps/server/src/repository.ts` | 单 Workspace 连续 sequence、追加事件、手写投影、WS 广播；仅内存 |
| 真实 Runner | `apps/server/src/stepcode-main-agent-runner.ts` | 请求 Main Agent JSON Plan、派发 Child、解析结果、Issue 重规划、状态完成检查 |
| 模拟 Runner | `apps/server/src/simulated-agent-runner.ts` | 数仓/分析/通用模板，验证产品闭环；不代表模型自主规划能力 |
| Web 状态 | `apps/web/src/state/workspace.ts`、`events.ts` | REST 快照、事件历史、WS 重连、sequence 补洞、用户 Intent |
| 画布与 Inspector | `apps/web/src/features/canvas/*`、`features/inspector/Inspector.tsx` | React Flow 节点/依赖投影、任务详情、Context、Session、Artifact、Issue、事件 |
| 静态 Demo | `demo/index.html` | 单文件、离线、纯内存原型；不连接真实 StepCode 或用户数据 |

## 核心执行链

### 真实模式

1. **[事实]** Web 提交 Goal：先 `POST /api/workspaces/:id/goal`，再 `POST /api/workspaces/:id/run`。依据：`apps/web/src/state/workspace.ts:198-212`。
2. **[事实]** Runtime 要求 Goal 存在、同一 Workspace 仅一个 active run，随后同步 `await runner.run(workspaceId)`；长任务期间 `/run` HTTP 请求可能一直等待。依据：`apps/server/src/runtime.ts:136-166`。
3. **[事实]** Main Runner 通过 Adapter 启动 Main Session，发送只允许 JSON Plan 的 Prompt，等待 `agent_settled`，Zod 校验 1–30 个 Task 的 Plan。依据：`stepcode-main-agent-runner.ts:86-155,173-212`。
4. **[事实]** Host 创建 PlanVersion、Task、`depends_on` 依赖和每个 Task 的 Context Packet v1。依据：`apps/server/src/runtime.ts:244-314,580-605`。
5. **[事实]** `dispatchReadyTasks` 先计算 ready 列表，再 `for ... await executeTask`，因此当前真实子任务实际串行。依据：`stepcode-main-agent-runner.ts:224-249`。
6. **[事实]** Child Prompt 只包含 Task 标题、目标、验收、输出契约和 root；没有 Context Packet ID、Artifact 引用或 Decision。依据：`stepcode-main-agent-runner.ts:279-290`。
7. **[事实]** Child 返回 JSON 经 Zod 解析；解析失败会降级为 `completed`，随后自动 `review → done`。Artifact 只登记 `memory://` 元数据，正文未持久化。依据：`stepcode-main-agent-runner.ts:291-315,332-340`。
8. **[事实]** Issue 可触发 Main Agent 重规划、动态 Branch 或 Human Input；人工回答会生成 Decision、升级 Context、创建 Plan v+1 并恢复调度。依据：`stepcode-main-agent-runner.ts:318-330,369-394`、`apps/server/src/runtime.ts:199-241,412-507,539-577`。
9. **[事实]** 完成检查仅判断所有 Task 为 `done`、无 pending Human Input、无 open blocking Issue，不验证验收标准、产物内容或测试证据。依据：`stepcode-main-agent-runner.ts:396-403`。

### 模拟模式

**[事实]** 模拟模式复用同一 Web、Fastify、Runtime、Repository、REST/WS 和投影链，只把 Runner 替换为关键词模板。它同步生成 Session、Artifact 和状态迁移，不调用模型或外部网络。依据：`apps/server/src/app.ts:75-88`、`apps/server/src/simulated-agent-runner.ts:7-25,677-701`。

### 静态 Demo

**[事实]** `demo/index.html` 是自包含单文件，内联 CSS/JS，无外部脚本、样式、`fetch` 或 WebSocket，仅使用内存状态，并明确标注 Prototype。依据：`demo/index.html`、`web-canvas-static-demo-analysis.md:107-160`。

## 质量与验证结果

### 本次自动化验证

**[测试]** 在仓库根目录执行 `pnpm check`，退出码 0：

| 检查 | 结果 |
| --- | --- |
| Typecheck | 4 个工作区全部通过 |
| Adapter 测试 | 3 个文件、15 项通过 |
| Server 测试 | 3 个文件、12 项通过 |
| Web 测试 | 4 个文件、10 项通过 |
| Contracts 测试 | 无测试文件，`passWithNoTests` 通过 |
| Build | 4 个工作区全部通过 |
| Web 构建警告 | 主 JS chunk 501.54 kB，超过 500 kB；React Compiler `"use no memo"` 模块级指令可能未被保留 |

**解释边界：** 以上证明代码可类型检查、可测试、可构建，不证明真实 StepCode 协议兼容、真实模型规划质量、持久化恢复、并行调度、权限安全或 PRD 场景已验收。

### 模拟模式浏览器冒烟

**[冒烟]** 证据目录：`test/smoke-simulated-2026-12-01/`。

- 使用 `WORKSPACE_AGENT_MODE=simulated`、独立端口、Playwright/Chromium headless、1600×1000 视口。
- 业务断言全部通过：Workspace 创建、Goal、Plan v1、6 Task、Issue、Fix Branch、`waiting_for_human`、节点选择、暂停/继续、人工回答、Decision、Plan v2、Branch merged、Issue resolved、6/6 done、8 Artifact、Completed、Reset。
- 91 个事件；控制台错误 0、网络错误 0、HTTP 4xx/5xx 0、后端服务错误 0；无非 `127.0.0.1` 请求。
- 发现 1 个显示缺陷：暂停、继续及完成后的部分截图中 React Flow 主画布空白，迷你地图仍有节点；fit-view 未恢复。API 状态、指标和 Inspector 正确，核心业务断言未受影响。
- 该结果只证明“模拟 Runner + 真实 Web/Fastify/Runtime/Repository/WS”闭环，不证明真实 StepCode 或真实模型执行。

### 静态 Demo 验证

**[冒烟]** `demo/index.html` 通过 `file://` 离线加载，外部 HTTP(S) 资源为 0；节点选择、运行、暂停、继续、Issue/Branch、人工输入、Plan v1→v2、完成和重置均通过。初始与完成态截图显示三栏布局正常。依据：`web-canvas-static-demo-analysis.md:107-160`。

### 未验证项

- **[事实]** 未调用真实 StepCode 模型或凭据，未执行真实 RPC 端到端、真实项目自主规划验收、浏览器真实 Runner E2E、性能压测、安全渗透或生产部署。
- **[事实]** 未测试删除/归档、Task 取消、Checkpoint 恢复，因为对应接口或实现不存在。
- **[事实]** 当前目录及其父目录不是 Git 工作树，`git status` 返回 `fatal: not a git repository`，无法提供提交号或 diff 基线。
- **[事实]** README 自述“真实 StepCode 已在任意 Node CLI 目标上自主完成实现 → 测试 → README → 验证”，但当前探查未找到对应可复现测试记录或证据索引；应视为未独立验证的项目声明。

## 完成度

### 总体判断

**[推测]** 若以“能演示核心产品故事”为标准，当前已完成一个较高保真的垂直切片；若以 PRD P0 验收为标准，MVP 尚未完成。`prd-implementation-gap-analysis.md:6` 按 23 项 P0 功能需求统计为 4 项已实现、19 项部分实现，可作为当前差距基线，但不是生产验收评分。

### 分层完成度

| 层 | 当前完成度 | 依据 |
| --- | --- | --- |
| 产品契约与文档 | 较完整 | PRD、技术设计、协议、数据模型、运行时、ADR-001～006 均存在；PRD 仍为 Draft v0.1 |
| 静态 Demo | 可演示 | 自包含离线，核心交互冒烟通过；有可访问性与固定画布尺寸限制 |
| Web 产品界面 | 部分完成 | 画布、Inspector、Session、人工输入、实时同步已有；Issue 节点、关键路径、完整 Session 操作缺失 |
| 后端 API/事件骨架 | 部分完成 | REST/WS、内存事件、投影、人工回答闭环已有；无持久化、认证、完整取消/归档/删除 |
| StepCode Adapter | 单元级完成 | RPC JSONL、进程生命周期、错误处理 15 项测试通过；真实版本兼容未验证 |
| 真实 Agent 编排 | 骨架完成 | 可请求 Plan、派发 Child、处理 Issue；串行、Context 未传递、完成门禁缺失 |
| 模拟业务闭环 | 已验证 | Issue→Branch→Human Input→Plan v2→Completed 浏览器冒烟通过 |
| 生产治理 | 未完成 | 持久化、预算、并发准入、权限、审计重放、恢复、证据验收均不完整 |

### 当前状态关键词

**[事实]** 可运行、可构建、可测试、模拟闭环通过；内存存储、真实串行、上下文链断裂、完成判定过宽、安全边界缺失。依据：`pnpm check` 输出、冒烟报告及上述源码证据。

## 风险与限制

按影响与发生概率排序，列出最重要的 5 项。

### R1：重启丢失全部 Workspace 状态

- **等级：严重 / 高概率。**
- **[事实]** `InMemoryWorkspaceRepository` 只有进程内 `Map` 和监听器；Workspace、Event、Artifact 元数据、SessionRef 均无数据库或文件快照。依据：`apps/server/src/repository.ts:60-62`。
- **后果：** 部署、刷新进程或崩溃后目标、任务、审计和产物索引消失，直接违反 P0 持久化、恢复和审计要求。
- **建议：** MVP 引入 SQLite，生产评估 PostgreSQL；持久化领域对象与 Event，启动时重建 Snapshot、Ready 队列和失效 Session。

### R2：Workspace Policy 与访问控制未形成执行边界

- **等级：严重 / 高概率。**
- **[事实]** `allowedRoots`、`maxConcurrency`、`maxTokens`、`requireApprovalForHighRisk`、`allowExternalNetwork` 主要是 Policy 字段；API/WS 无认证，CORS `origin: true`，WS 向所有连接广播全部 Workspace 事件。依据：`apps/server/src/app.ts:63-66,163-169`、`apps/server/src/repository.ts:64-73`。
- **后果：** 越界路径、网络、并发、成本和高风险操作可能未被 Workspace 层阻止；跨 Workspace 事件存在泄露面。
- **建议：** 先增加本地认证和 Workspace 级授权，再把 Policy 接入派发准入、StepCode permission 回调和 WS 订阅过滤。

### R3：完成判定缺少证据门禁，可能误报成功

- **等级：严重 / 高概率。**
- **[事实]** Child JSON 解析失败会降级为 `completed`；无 blocking Issue 时直接 `review → done`；`completeIfFinished` 只检查状态，不验证 outputContract、acceptanceCriteria、产物存在性或测试证据。依据：`stepcode-main-agent-runner.ts:291-302,332-340,396-403`。
- **后果：** Assistant 文本或协议解析失败可能被当成任务完成，用户收到未经验证的交付。
- **建议：** 禁止解析失败默认完成；完成前执行结构化验收，校验必需 Artifact、测试/命令证据和 outputContract，并记录独立 Review 结果。

### R4：Context、Artifact 与 Stale 传播没有进入真实执行链

- **等级：高 / 高概率。**
- **[事实]** Host 会创建 Context Packet，但真实 Child Prompt 不传 Packet ID、Artifact 引用或 Decision；真实 Artifact 使用 `memory://`，正文未落盘；`artifact.versioned`、`task.staled` 没有完整发射和递归消费者传播，`staleTaskIds` 仅是 replan payload。依据：`stepcode-main-agent-runner.ts:279-315`、`apps/server/src/runtime.ts:539-605`、`packages/contracts/src/events.ts`。
- **后果：** 下游任务可能基于不完整信息执行；上游变化后无法可靠判断和精确重跑受影响任务。
- **建议：** 定义可版本化 Context/Artifact 引用协议并注入 Child Prompt；保存真实产物内容；实现 `artifact.versioned → task.staled` 递归传播和重跑范围计算。

### R5：真实调度串行，预算、并发与暂停/取消语义不一致

- **等级：高 / 高概率。**
- **[事实]** ready Task 被逐个 `await`；`maxConcurrency` 不参与 admission control，`maxTokens/usedTokens` 没有派发预留和结算；pause 只把 running Task 标为 waiting，不 abort 正在运行的 Child；无 Task/Workspace cancel API。依据：`stepcode-main-agent-runner.ts:224-249`、`apps/server/src/runtime.ts:168-197,354-374`、`apps/server/src/app.ts:128-160`。
- **后果：** 并行与性能承诺无法兑现，成本边界失守；用户以为暂停后模型/工具可能仍产生副作用。
- **建议：** 实现有界并发调度器、预算账本、重试上限和写冲突隔离；暂停/取消必须传播到 Adapter 并确认子进程终止；补齐竞态与故障注入测试。

### 其他重要限制

- **[事实]** 状态机允许 `planned → running`、`waiting → running`、`running → done`，且不校验依赖、Context、Blocking Issue、预算、并发或验收证据。依据：`apps/server/src/state-machine.ts:16-38`。
- **[事实]** 真实 Runner 没有自动 `mergeBranch` 调用点，也没有基于 Artifact 新版本自动重跑 done Task。依据：`end-to-end-execution-architecture.md:51-65`。
- **[事实]** 动态任务主要是 Issue→Branch 路径，缺少通用 `create_task`、重复检测、环检测、收益评估和越界确认。依据：`apps/server/src/runtime.ts:412-470`。
- **[事实]** `/run` 同步等待整个执行流程，真实模式运行超时配置为 600 秒，容易受代理/网关超时影响。依据：`apps/server/src/runtime.ts:136-166`、`apps/server/src/app.ts:87`。
- **[事实]** Web 重连只补事件，不主动刷新快照；补洞失败无可见状态。依据：`apps/web/src/state/workspace.ts:123-169`。
- **[事实]** React Flow 冒烟中出现主画布空白缺陷；Web 主 chunk 超过 500 kB；50 Task/100 Session/20 并发/10 万 Event 与首屏 <2s、事件 <500ms 目标未压测。依据：冒烟报告、`pnpm check` 构建输出。
- **[事实]** PRD 仍为 Draft v0.1，默认自治级别、Artifact 存储、worktree、Review 流程等开放问题尚未完全收敛。依据：`docs/PRD.md:1-10`、`prd-implementation-gap-analysis.md:125`。

## 建议下一步

### 第一阶段：先保证正确性、安全性和可恢复性

1. **建立持久化与恢复基线。** 增加 SQLite Repository 和迁移；覆盖 Workspace、Plan、Task、Dependency、SessionRef、Artifact 元数据、Decision、HumanInput、Event；增加进程重启恢复测试。
2. **收紧完成门禁。** 禁止 Child JSON 解析失败默认 completed；完成前验证 outputContract、acceptanceCriteria、必需 Artifact 和测试证据；增加“无证据不得 Done”的契约测试。
3. **落地访问控制与 Policy。** API/WS 增加认证和 Workspace 授权；派发前检查 allowedRoots、maxConcurrency、maxTokens、网络和高风险审批；WS 按 Workspace 订阅。
4. **修复进程控制语义。** pause/cancel 必须 abort 或挂起 Child 并确认进程退出；补齐 Task/Workspace/Session 取消、重试和竞态测试。
5. **统一状态机与事件契约。** 移除绕过 Ready/Review 的迁移；校验 DAG、重复 key、未知依赖和环；Event append 增加 schema 校验和 runId/sessionId/planVersion 迟到事件防护。

### 第二阶段：打通真实多任务协作链

1. **实现有界并发调度器。** 支持依赖准入、并发上限、预算预留、重试上限、冲突组和 worktree/串行策略；用两个无依赖 Task 验证最大并发达到配置值。
2. **打通 Context/Artifact。** Child Prompt 显式携带 Context Packet、Goal 约束、Decision 和版本化 Artifact 引用；真实产物内容落盘或对象存储，并按 hash/version 读取。
3. **实现 Stale 与重跑。** Artifact 新版本触发直接/间接消费者 `task.staled`，计算最小重跑集合，更新 Plan Version，并保证事件可重放。
4. **完善真实 Branch 收尾。** 真实 Runner 调用 merge、冲突检查、Review 和重跑；不能只依赖模拟 Runner 的完整闭环。
5. **将 `/run` 改为异步 job。** 立即返回 runId，通过 WS/Event 推送进度、完成和失败，避免长 HTTP 请求超时。

### 第三阶段：补产品契约与验收证据

1. 增加复杂度/执行策略输出 schema，验证真实 StepCode 在真实项目上的拆解质量。
2. 补齐归档、删除、Task 级暂停/恢复/取消、Session 历史/切换/重试/取消。
3. 将 Issue 投影为图节点，补充 Blocks 边、关键路径、Ready 集合和阻塞原因。
4. 修复 React Flow 空白、重连快照刷新、补洞失败可见性和 Inspector 可访问性。
5. 建立真实 StepCode RPC E2E、浏览器 E2E、重启恢复、权限绕过、预算耗尽、并发冲突和性能基准测试；为 README 的真实集成声明附可复现证据。

## 证据索引

| 编号 | 类型 | 路径 | 支撑结论 |
| --- | --- | --- | --- |
| E1 | 产品事实 | `README.md:3-13,38-71,117-133` | 项目定位、运行方式、当前状态自述与限制 |
| E2 | 产品契约 | `docs/PRD.md:24-69` | 用户价值、产品边界、目标与非目标 |
| E3 | 架构决策 | `docs/adr/ADR-001-decoupled-workspace-host.md`、`ADR-006-main-agent-control-plane.md` | Host/Main Agent/StepCode 职责边界 |
| E4 | 源码事实 | `apps/server/src/app.ts:63-88,109-169` | Runner 选择、REST/WS、CORS、认证缺失、同步 run |
| E5 | 源码事实 | `apps/server/src/repository.ts:60-129` | 内存存储、sequence、事件追加、投影与广播 |
| E6 | 源码事实 | `apps/server/src/runtime.ts:136-241,244-375,412-605` | 生命周期、pause/resume、Plan、Session、Artifact、Branch、Human Input、Context、replan |
| E7 | 源码事实 | `apps/server/src/stepcode-main-agent-runner.ts:224-349,396-403` | 串行派发、Child Prompt、解析降级、memory Artifact、完成门禁 |
| E8 | 源码事实 | `apps/server/src/state-machine.ts:4-38` | 当前允许的状态迁移及校验边界 |
| E9 | 源码事实 | `packages/stepcode-adapter/src/rpc.ts:56-61,324-349` | RPC 启动参数、Child 隔离环境变量、子进程启动 |
| E10 | 源码事实 | `apps/web/src/state/workspace.ts:91-170` | REST 快照、WS 重连、补洞、quiet refresh |
| E11 | 源码事实 | `apps/web/src/features/canvas/model.ts:27-75` | 画布仅由 Task/Dependency 构建及布局方式 |
| E12 | 本次测试 | 仓库根目录 `pnpm check`，退出码 0 | 类型检查、37 项测试、构建通过及警告 |
| E13 | 冒烟证据 | `test/smoke-simulated-2026-12-01/report.md`、`browser-evidence.json`、`screenshots/` | 模拟模式完整业务闭环、91 事件、0 错误、React Flow 显示缺陷 |
| E14 | 既有分析 | `product-contract-and-architecture.md` | 产品契约、P0/P1/P2、关键验收差距 |
| E15 | 既有分析 | `end-to-end-execution-architecture.md` | 真实/模拟调用链、事件一致性、并行与阻塞行为 |
| E16 | 既有分析 | `backend-api-runtime-analysis.md` | API 清单、仓储、状态机、运行时限制 |
| E17 | 既有分析 | `prd-implementation-gap-analysis.md` | FR-001～023 差距矩阵、风险排序、专项探针结果 |
| E18 | 既有分析 | `web-canvas-static-demo-analysis.md` | Web 模块、状态同步、静态 Demo 验证与可访问性风险 |
| E19 | 本次环境事实 | `git status --short --branch` 退出码 128 | 当前目录不是 Git 工作树，无提交基线 |

