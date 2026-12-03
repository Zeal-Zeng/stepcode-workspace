# Step Workspace 产品契约与架构边界

> 基线：`docs/PRD.md`、`docs/TECHNICAL_DESIGN.md`、`docs/WORKSPACE_RUNTIME.md`、`docs/PROTOCOLS.md`、`docs/DATA_MODEL.md`、ADR-001～006，以及当前仓库实现与测试。  
> 证据核验日期：2026-12-01。本文区分“产品契约”与“当前实现证据”，不把静态 Demo、模拟 Runner 或单元测试通过等同于生产验收。

## 产品定位

Step Workspace 是由 **Main Agent 自主驱动的项目工作空间 / Workspace Host**：用户提供 Goal Brief（目标、成功标准、非目标、约束、预算、验收和自治级别），Main Agent 自动分析项目、拆解任务图、派发子会话、管理显式上下文与产物、处理 Issue/Branch、在异常时请求人类输入，并基于证据完成交付。

核心用户契约：

1. 用户只拥有意图和最终验收权，不手动拆 Task、连依赖、复制上下文或管理每个 Session。
2. Main Agent 是计划权威；Workspace Host 是执行与一致性权威；Web 画布只是状态投影。
3. 简单目标可以只用一个 Session，不为可视化强行拆任务；复杂目标才展开任务图。
4. 默认不共享完整 transcript，只共享版本化 Context Packet、Artifact 引用、Decision 和结构化 Task Result。
5. 完成必须有产物和验证证据；`agent_end`、命令退出或 Assistant 文本都不能单独证明完成。
6. 自治必须有边界：范围、预算、并发、权限、风险和业务口径越界时必须请求人类确认。

产品不是 StepCode 的网页聊天壳、手工流程图工具、第二个 Agent Loop、简单多 Session 管理器，也不替代 StepCode 的模型、工具、权限或 Session 运行时。

MVP 要验证的最小闭环是：

```text
用户提交 Goal Brief
→ Main Agent 检查项目并生成 Plan v1
→ 自动创建任务并并行执行子会话
→ 子任务报告 Issue
→ Main Agent 动态创建 Fix/Investigation Branch
→ 必要时创建一次结构化 Human Input Request
→ 用户回答生成 Decision
→ 生成 Plan v2，合并支线并重跑受影响任务
→ 验证产物与证据，Workspace Completed
```

## 职责边界

| 能力 | StepCode | Step Workspace / Main Agent / Host |
| --- | --- | --- |
| Agent Loop | 实现并运行 | 不复制、不修改、不替代 |
| 模型调用与 Provider | 负责 | 不实现 Provider，不读取 Provider 凭据 |
| 工具执行与权限 | 负责具体工具策略、项目信任和审批 | 增加 Workspace Policy；不绕过 StepCode permission |
| Session 与执行轨迹 | 持久化 Session JSONL、消息和工具轨迹 | 保存 SessionRef、索引、运行状态和关联关系 |
| 目标与任务规划 | 提供执行能力 | Main Agent 理解目标、评估复杂度、拆解和重规划 |
| Task Graph / Dependency | 不负责 | Host 持久化并校验计划、依赖、版本和状态 |
| Context / Artifact | 提供消息、文件和执行产物机制 | 负责 Context Packet 编排、Artifact 登记/版本/引用/过期 |
| 子会话生命周期 | 提供 RPC/SDK | Host 统一启动、停止、并发、预算、取消和恢复 |
| 人工输入 | 提供 dialog / permission / extension UI 通道 | 产品化 Human Input Request、Decision 和任务恢复 |
| Web 画布 | 不负责 | 展示 Goal、Task、Issue、Branch、Session、Artifact 和 Event |

权威关系必须同时成立：

- **Main Agent 是计划权威**：通过 Workspace 工具表达建图、派发、重规划、Issue/Branch 和验收意图，不直接写数据库或启动进程。
- **Host 是执行权威**：校验 Schema、幂等性、版本、依赖环、预算、并发、风险和权限；只有 Orchestrator 可以把 Task 从 Ready 推进到 Running。
- **UI 是投影与意图入口**：用户操作转换为 Intent，由 Main Agent/Host 处理；UI 不直接修改 Task 状态，也不维护第二套状态机。
- **Adapter 是隔离层**：上层只依赖稳定 Adapter 接口，不依赖 StepCode 内部 `dist` 布局或 Session JSONL 内部实现。

集成阶段：

- **P0**：`step --mode rpc --include-live-events`，严格 JSONL 子进程 Adapter。
- **P1**：`step --sdk-stdio`，增加长度前缀协议、权限回调、hooks 和流式输入能力。
- **P2**：可选 in-process SDK，降低进程开销但提高耦合。

当前 StepCode 子 Agent 只允许一层 fan-out。因此所有 Child Session 由 Workspace Orchestrator 启动；Main Agent 只能请求 Host 派发；Child 不创建孙 Agent，发现问题后上报 Issue Report，由 Main Agent 创建兄弟任务或支线。

## 核心对象

| 对象 | 契约职责 | 关键关系 |
| --- | --- | --- |
| Workspace | 长期项目空间、Policy、预算、生命周期和当前计划指针 | 1-1 Goal；1-N PlanVersion、Session、Artifact、ContextPacket、Decision、Issue、Branch、HumanInputRequest、Event、Checkpoint |
| Goal | 用户意图与边界：objective、successCriteria、nonGoals、constraints、acceptance | 属于唯一 Workspace；是 Context Packet 的根引用 |
| PlanVersion | Main Agent 某一次任务图快照，记录版本、原因和变化 | 1-N TaskNode；显著建图/重规划创建新版本；旧版本保留用于审计和恢复 |
| TaskNode | 可独立执行和验收的工作单元，包含 Brief、状态、健康度、风险、输出契约和验收标准 | 属于 PlanVersion；可有 parent/origin；N-N Dependency；1-N Session/Attempt/ContextPacket；N-N Artifact |
| Session | StepCode 执行对象，不是产品任务状态本身 | 一个 Task 可有多个 Session（首次、重试、分支、恢复）；Main Control Session 属于 Workspace，`taskId=null`；Child Session 通常绑定一个 Task |
| ContextPacket | 父任务传给子任务的唯一正式上下文包 | 引用 Goal、Project、Artifact、Decision，包含约束、假设和摘要；版本不可变；输入变化后消费者标记 Stale |
| Artifact | 可版本化的输入/输出及元数据 | 由 Task 生产、被 Task 消费；内容与元数据分离；新内容创建新版本，旧版本保留 |
| Issue | Bug、数据问题、阻塞或风险 | 由 Task 报告；影响多个 Task；可作为 Blocking Issue 阻塞任务；可被 Branch 处理 |
| Branch | 从原任务派生的调查、修复、研究、审查或恢复支线 | 源于 originTask；可关联 Issue；通常对应一个 Branch Task；产出 Artifact，验证后合并或丢弃 |
| HumanInputRequest | 结构化、最小阻塞范围的人类决策请求 | 属于 Workspace；阻塞指定 Task 集合；回答后最多生成一个 Decision，并触发 Context/Plan 更新和任务恢复 |
| Decision | 已确认决策、假设或业务口径 | 可来自 Main Agent、人类或 Review Task；影响指定 Task，并进入相关 Context Packet |
| Event | Workspace 内不可变事实事件 | 关联 Workspace、PlanVersion、Task、Session、Run；sequence 单调递增；Snapshot 只是投影 |
| Checkpoint | 恢复点 | 保存 Plan、Task、SessionRef、Artifact 版本、Pending Human Input、预算和并发计数 |

关系主线：

```text
Workspace ──owns── Goal
   └──contains── PlanVersion ──contains── TaskNode
                                   ├──depends on / consumes── TaskNode + Artifact version
                                   ├──executed by── Session + Attempt
                                   ├──receives── ContextPacket
                                   ├──produces / consumes── Artifact
                                   ├──reports── Issue ──resolved by── Branch ──runs── Branch Task
                                   └──blocked by── HumanInputRequest ──answers── Decision
Workspace ──records── Event（事实） ──projects to── Snapshot（可重建投影）
```

关键不变量：

- 同一 Task 最多一个 Active Session；Running Task 必须有 Active Attempt。
- Task Graph 不得有环；依赖必须携带类型、必需性、产物版本约束和失败策略。
- Artifact 与 Context Packet 版本不可变；上游版本变化必须传播 Stale。
- Human Input 只接受一次有效回答；回答必须形成可审计 Decision。
- Event 只追加、sequence 连续单调；迟到事件必须匹配 `sessionId/runId/planVersion`，否则只记录不更新当前状态。
- 删除 Workspace 不得默认删除 StepCode Session；Session 消息内容不复制到 Workspace DB。

## 状态与事件

### Task 状态机

规范状态：

```text
Planned → Ready → Running → Waiting → Ready
                  │          │
                  ├→ Review → Done
                  │    └──→ Running（返工）
                  └→ Failed
Waiting → Failed（超时或拒绝）
非终态 → Canceled
Done / Failed / Canceled 为终态；重跑创建新 Attempt 或新 Task。
```

约束：

- 只有 Orchestrator 可以执行 `Ready → Running`。
- `Running → Waiting` 必须记录 `waitingReason`：dependency、human_input、approval、budget、external_resource、stale_input、conflict。
- `Waiting → Ready` 必须重新评估全部必需依赖、产物版本、Context Packet、Blocking Issue、人工请求、预算和并发。
- `Review → Done` 需要验收证据；Done 不能直接回到 Running。
- 生命周期与健康度分离：健康度为 On Track / At Risk / Blocked / Failed。

Ready 条件：必需 DependsOn/Consumes 已满足、输入 Artifact 存在且未过期、Context Packet 已生成、无高优先级 Blocking Issue、无 Pending Human Input、Workspace 未暂停/取消、预算和并发允许。优先级依次为关键路径、业务优先级、下游解锁任务、创建时间。

### Workspace、Session 与人工请求

- Workspace：Draft → Planning → Running，可进入 Paused / WaitingForHuman / Reviewing，终态为 Completed / Failed / Canceled；具体迁移由状态机校验。
- Session：Starting → Ready → Running → Settled → Closed，可 Failed / Canceled。`agent_settled` 才是完整运行结束边界；`agent_end` 不代表重试、压缩恢复和队列续跑全部结束。
- HumanInputRequest：Pending → Answered / Dismissed / Expired / Canceled。回答只接受一次，并生成 Decision、升级 Context Packet、重评估 Waiting Task。
- Artifact：Registered → Versioned → Consumed → Stale → Archived；新版本使直接和间接消费者进入 Stale 评估。
- Issue：Open → Investigating → Resolved / Dismissed。
- Branch：Planned → Running → Merged / Discarded / Failed。

### Event 契约

Event envelope 至少包含 `id、type、schemaVersion、workspaceId、planVersionId、taskId、sessionId、runId、sequence、timestamp、payload`。Event 不可变，修正创建新 Event；WebSocket 客户端按 sequence 去重和补洞。

核心事件族：

- Workspace / Goal：`workspace.created`、`workspace.state_changed`、`goal.updated`、`workspace.completed`。
- Plan / Task：`plan.created`、`plan.replanned`、`task.created`、`task.state_changed`、`task.health_changed`、`task.staled`。
- Session：`session.started`、`session.progress`、`session.settled`、`session.failed`。
- Context / Artifact：`context.created`、`context.updated`、`artifact.created`、`artifact.versioned`。
- Issue / Branch：`issue.created`、`issue.resolved`、`branch.created`、`branch.merged`。
- Decision / Human：`decision.recorded`、`human_input.requested`、`human_input.answered`、`human_input.expired`。
- Budget：`budget.threshold_reached`。

StepCode 事件映射：`agent_start/message_*/tool_execution_*/compaction_*/queue_update` 投影为 `session.progress`；`agent_settled` 投影为 `session.settled`；`extension_ui_request` 可投影为 Human Input 或通知。完成判定必须同时满足 `agent_settled`、无未处理队列/重试/压缩恢复，并记录 failure；不能从 transcript 推断成功。

### 文档与当前实现的状态差异

当前 `apps/server/src/state-machine.ts` 允许的 Task 迁移比运行时文档更宽，例如 `planned → running/waiting/failed`、`running → done`、`waiting → running`。这可能是实现捷径，但会绕过 Ready 准入、Review 证据和部分等待原因约束。MVP 验收前应统一规范状态机与实现迁移表，并增加拒绝非法迁移的契约测试。

## MVP / P1 / P2

### P0：MVP 必须具备

PRD FR-001～FR-023：

- **Workspace 与目标**：Workspace 创建/查看/暂停/恢复/归档/删除；Goal Brief；持久化 Main Control Session；自动复杂度评估。
- **规划与执行**：自动任务拆解和 Plan Version；依赖推断；RPC/SDK 子会话派发；预算、并发和冲突约束下的并行调度。
- **上下文与产物**：Context Packet 创建/版本化/传递；Artifact 登记/版本/引用/展示；结构化 Task Result、证据、问题和用量。
- **异常与重规划**：Issue/Branch；动态重规划、Stale 标记和任务恢复；结构化 Human Input Request，回答后生成 Decision 并恢复。
- **可视化与操作**：WebSocket 实时事件；Goal/Task/Issue/Branch/依赖/关键路径画布；Inspector；Session 查看、恢复、切换、重试、取消；Workspace/Task 级暂停、恢复、取消。
- **治理**：审计日志；StepCode Adapter；Workspace 访问、工具权限和高风险审批边界。
- **动态子任务**：Main Agent 在执行中持续评估并自主创建新 Task，自动补充 Brief、Context、依赖、验收标准和 Plan Version；越界任务请求人工确认。

P0 集成模式是 RPC JSONL。MVP 规模目标是 2～5 个并行子 Session，单 Workspace 建议至少支持 50 Task、100 Session 记录、20 并发 Running Session、10 万 Event。

### P1：增强能力

PRD FR-101～FR-110：

- 关键路径分析与高亮。
- Token、成本、时间和并发预算配置与告警。
- 按任务类型分配模型和 thinking level。
- Checkpoint 恢复。
- 产物版本对比。
- 状态、类型、模型、标签、健康度高级过滤。
- 列表视图和甘特视图。
- 数仓、数据分析、研发模板。
- 阻塞、人工请求、预算和完成通知。
- 导出 Plan、事件、交付报告和会话 HTML。
- 集成升级：SDK stdio Adapter。

### P2：后续能力

PRD FR-201～FR-206：

- 多人协作、评论、@成员、共享 Review。
- 组织权限、团队空间、角色和审计。
- 跨 Workspace 任务和产物依赖。
- 用户或组织自定义拆解/调度策略。
- 高级、可复用、版本化工作流模板。
- 基于执行事件的自动复盘。
- 集成升级：可选 in-process SDK。

### 范围解释

- PRD 把“基础审计和恢复”放入 P0，把完整 Checkpoint 恢复放入 P1；因此 P0 至少必须保证刷新/进程重启后领域状态可恢复，不能以 InMemory 实现替代。
- P0 的“关键路径画布”与 P1 的“关键路径分析”存在粒度差异：P0 至少要展示和支撑调度优先级，P1 才要求完整自动分析和高亮能力。
- 模板属于 P1；模拟 Runner 中的数仓/分析/研发场景只能作为测试基线，不能当作 P0 的 Main Agent 自主规划证据。

## 关键验收条款

### PRD 要求与当前实现证据

| 关键条款 | 当前证据 | 结论 / 仍需验证 |
| --- | --- | --- |
| 用户只输入 Goal Brief，Main Agent 自动生成合理任务图 | `StepCodeMainAgentRunner` 会向 Main Session 请求 JSON Plan；`stepcode-main-agent-runner.test.ts` 用 ScriptedAdapter 验证采用 Agent Plan 而非场景模板 | **部分证据**：真实 StepCode、真实项目上的拆解质量和 `assess_complexity` 尚未验证 |
| 至少两个独立任务并行执行 | 模拟场景和单测覆盖依赖图；`dispatchReadyTasks` 当前对 ready 列表逐个 `await executeTask` | **未实现并行**：需并发调度、冲突组、资源锁和加速比测试 |
| 执行中动态新建子任务，自动获得 Brief、Context、依赖、验收和 Plan Version | `createDynamicBranch` 能创建 Branch Task、Context Packet 和 BranchedFrom 关系；模拟测试覆盖 Issue→Branch→Plan v2 | **部分证据**：仅覆盖 Issue 分支场景；缺少通用动态任务工具、重复检测、成环检测、收益评估和越界确认 |
| 低风险子任务自主创建，越界任务请求人工确认 | 有 `autonomyLevel`、`riskLevel`、Policy 字段和 Human Input 模型 | **未完整实现**：当前分支创建只检查 maxTasks，没有预算/风险/范围确认流程 |
| 上游 Artifact 变化标记下游 Stale，并精确重跑 | 类型和 Event 目录包含 `task.staled`、`artifact.versioned`；Plan replan payload 有 staleTaskIds | **未实现完整传播**：当前 Repository 没有 Artifact 版本约束比较、递归消费者标记或 `task.staled` 发射 |
| Context Packet 版本化、可审计、可重建，并显式传递 | Host 会创建/更新 Context Packet 并计算 content hash；人工回答会升级相关 Packet | **部分证据**：真实 Child Prompt 未包含 Context Packet ID、Artifact 引用或 Decision；权限访问原因也未实现 |
| Artifact 登记、版本、哈希、引用和展示 | `createArtifact` 写 Event 和投影；UI Inspector 展示 Artifact；模拟测试验证 v1→v2 | **部分证据**：真实 Runner 使用 `memory://` URI，未落盘；缺少不可变版本约束、访问控制、过期和对象存储 |
| 结构化 Task Result 包含证据、Issue、用量 | 真实 Runner 用 Zod 校验 Child JSON；模拟测试覆盖结果和 Artifact | **部分证据**：Schema 仅含 completed/blocked/failed，缺少 PRD 的 completed_with_issues/canceled；解析失败会降级为 completed，存在误报风险 |
| Issue/Branch 自动处理并合并 | 模拟数仓、分析、研发测试覆盖 Issue、Branch、Merge 和 Plan v2 | **模拟闭环通过**：真实 Main Agent 的 Issue 评估、合并冲突和高风险 Review 尚未验证 |
| Human Input 是结构化、可恢复的异常协作，回答后任务自动恢复 | REST/WS、Modal、Decision、Context 更新、Plan v2 和恢复均有实现；单测覆盖重复回答拒绝 | **模拟闭环通过**：真实 StepCode Runner 仅做简化恢复；请求超时、dismiss、defaultBehavior 和持久化恢复未完整实现 |
| 画布、Inspector、Session 和事件流状态一致 | Web 使用 REST Snapshot + WebSocket sequence 补洞；`events.test.ts` 覆盖旧 sequence/stale plan 过滤；Web 10 项测试通过 | **部分证据**：缺少浏览器 E2E、断线重连集成测试和视觉验收；不能由单测推断完整一致性 |
| 刷新/重启后 Workspace 可恢复 | 当前 `InMemoryWorkspaceRepository` 支持同进程 Snapshot/Event 读取 | **未满足 P0**：进程重启会丢失全部 Workspace；无 SQLite/PostgreSQL、Checkpoint 或恢复脚本 |
| Workspace/Task 级暂停、恢复、取消 | Pause/Resume/Reset 有 REST 和模拟测试；Adapter close 会 abort 并清理进程 | **部分实现**：没有 Task Cancel API；Pause 只把 Task 标为 Waiting，不中断正在运行的 Child；Workspace Cancel 未实现 |
| Event 不可变、sequence 单调、迟到事件不污染状态 | Repository 追加 Event 并递增 sequence；前端过滤旧 sequence/stale plan；WS 广播有测试 | **部分证据**：后端未按 runId/sessionId/planVersion 完整拒绝迟到事件；无 Event schema 运行时校验和重放恢复测试 |
| RPC JSONL 严格解析，`agent_settled` 才完成，取消无残留进程 | JSONL 编解码、分片/UTF-8、乱序响应、超时、abort、SIGKILL、协议错误均有测试；Adapter 15 项测试通过 | **Adapter 单元证据通过**：仍需真实 StepCode 版本兼容、extension UI、`steer/follow_up`、Session 恢复和故障注入 |
| 不绕过 StepCode 凭据、权限和项目信任 | Adapter 使用 StepCode 子进程；Child 设置禁用递归编排环境变量；Policy 有 allowedRoots/highRisk 字段 | **未完整实现**：API/WS 无认证，CORS 全开放，未接入 StepCode permission 审批；Workspace Policy 与工具权限的双层执行链缺失 |
| 完成必须有证据，不能由 Assistant 文本推断 | `agent_settled` 被用作运行结束；Task Result 可带 Artifact | **未满足**：真实 Runner 对无法解析的文本降级为 completed，并自动 Review→Done；没有 `workspace_verify_completion` 或独立验收门禁 |
| 预算、并发、成本和重试受控 | Policy 有 maxTasks/maxTokens/maxConcurrency；Repository 展示 budget 摘要 | **部分字段，未形成执行治理**：没有派发前预算预留、Ledger、并发准入、成本结算、重试 Attempt 和副作用未知时不重试策略 |
| 数仓和数据分析场景完整验收 | 模拟 Runner 和单测覆盖两类任务图、Issue、人工决策、Plan v2 和交付 Artifact | **模拟场景通过**：真实模型、真实仓库/数据、测试证据真实性、caveat 质量和性能均未验证 |
| 性能目标：首屏 <2s、事件延迟 <500ms、50 Task/100 Session/20 并发/10 万 Event | 构建成功；未发现对应基准测试 | **未验证**：需要负载测试、WebSocket 延迟测量、大画布和长会话列表测试 |

### 已执行的验证

在仓库根目录执行 `pnpm check`，结果：

- Typecheck：4 个工作区全部通过。
- 测试：Adapter 15 项、Web 10 项、Server 12 项，共 **37 项通过**；contracts 包无测试文件。
- Build：4 个工作区全部通过；Web Vite 构建成功。
- 构建警告：主 JS chunk 约 501.54 kB，超过 500 kB 提示阈值；React Compiler `"use memo"` 指令可能未被保留。该警告不阻断构建，但需要后续性能/兼容性核验。

这些结果证明当前代码可类型检查、可测试、可构建，**不证明**真实 StepCode 集成、持久化恢复、并行调度、权限安全或 PRD 场景已经验收。

### 总体判断

产品契约和架构边界已足够清晰：StepCode 负责 Agent 执行与权限，Workspace Host 负责项目级目标、计划、任务图、上下文、产物、异常协作和审计；Main Agent 负责受控规划，Host 负责受控执行，UI 只做投影和 Intent 入口。

当前仓库是一个可运行的**内存型原型 / 垂直切片**：已打通模拟和 ScriptedAdapter 下的 Goal→Plan→Issue/Branch→Human Input→Plan v2→Completed 闭环，但 P0 验收仍缺持久化、真实并行、通用动态子任务、Stale 传播、Task 取消、完整权限链、证据门禁和真实 StepCode 场景证据。不能据现有实现宣称 MVP 已完成。
