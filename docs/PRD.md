# Step Workspace PRD

| 项目 | 内容 |
| --- | --- |
| 产品代号 | Step Workspace |
| 文档状态 | Draft v0.1 |
| 更新日期 | 2026-12-12 |
| 产品形态 | Web 会话画布 + OpenCode Desktop 插件 |
| 目标读者 | 产品、设计、架构、前端、后端、Agent 运行时工程师 |
| 核心依赖 | OpenCode V2 Plugin / RPC / Session，兼容 StepCode Harness |

> **当前产品方向（2026-12-01）**：默认产品已简化为会话树画布，详见 [SESSION_CANVAS.md](SESSION_CANVAS.md)。本文后续的 Workflow、Task Graph、自动规划章节保留为历史设计和扩展能力，不再是默认交互。

> **OpenCode 插件形态（2026-12-12）**：P0 已落地为 OpenCode V2 插件。OpenCode Session 是会话与执行状态的权威来源；插件通过 `step-workspace.*` RPC 提供 Workspace、Session 树、归档、重命名、历史和事件能力。Web 通过本地 Fastify BFF 访问 RPC，Desktop 通过 GUI Plugin 提供侧栏、原生 Session 跳转和 `WebContentsView` 内嵌入口。插件不直接读取 `opencode.db`，不重复实现 Agent Loop，权限确认沿用 OpenCode 原生流程。

## 1. 背景

StepCode 已经具备终端内的 Agent 执行能力，包括会话、工具调用、子代理、Workflow、Goal、RPC 和 SDK。它擅长执行一个明确任务，但缺少面向复杂项目的工作空间：

- 用户需要在多个会话之间手动切换和复制上下文。
- 子任务、依赖、产物和阻塞关系没有统一的 product object。
- 长目标需要持续拆解、并行、重规划，而不是一次性聊天。
- 数仓开发、数据分析、功能研发等任务天然具有任务图和支线。
- 终端 TUI 适合单会话操作，不适合观察和管理多任务全局。

因此需要一个新的 Workspace Host：它不替代 StepCode 的 Agent Loop，而是在其上提供自主编排、任务图、上下文与产物管理，以及 Web 可视化。

## 2. 产品定位

> Step Workspace 是一个由 Main Agent 自主驱动的项目工作空间。用户定义目标，Main Agent 负责把目标变成可执行任务图、管理多个子会话、处理上下文与依赖、发现并修复支线问题，最终交付可验证的结果。

产品不是：

- StepCode 的网页聊天壳。
- 用户手动连线的流程图工具。
- 另一个 Agent Loop。
- 简单的多 Session 管理器。

产品是：

- StepCode 的 Workspace Host。
- Main Agent 的控制台。
- 多任务执行的驾驶舱。
- 人与 Agent 的异常协作界面。

## 3. 产品目标

### 3.1 用户目标

用户只需要：

1. 描述想完成的目标。
2. 提供必要约束、边界和验收标准。
3. 在 Main Agent 请求时补充信息或做决策。
4. 查看最终产物和验证证据。

用户不需要：

- 手动拆解任务。
- 手动创建子代理。
- 手动复制上下文。
- 手动维护依赖关系。
- 手动管理每个 Session 的生命周期。

### 3.2 产品目标

- 将复杂目标自动转化为可执行任务图。
- 支持多个子任务并行执行。
- 显式管理上下文、产物和依赖。
- 支持 Bug、数据问题、研究支线和动态重规划。
- 将人工输入限制在真正需要决策、确认或补充信息的时刻。
- 提供可观察、可恢复、可审计的执行过程。
- 与 StepCode 解耦，不修改其核心 Agent Loop。

## 4. 非目标

MVP 阶段不追求：

- 多人实时协同编辑同一画布。
- 任意可视化编程或工作流设计器。
- 用户手动维护任务图作为主要交互方式。
- 无限层级的 Agent 递归 fan-out。
- 全自动合并存在业务冲突的代码或数据口径。
- 替代 StepCode 的权限、工具和模型运行时。
- 在第一版支持所有行业和所有任务类型。

## 5. 设计原则

1. **Agent-owned plan**：计划和任务图的权威是 Main Agent，不是 UI。
2. **Human-owned intent**：用户拥有目标、约束、预算和最终验收权。
3. **Canvas as projection**：画布展示 Agent 的状态和决策，不成为第二套状态机。
4. **Explicit context**：默认不共享完整 transcript，只共享 Context Packet 和 Artifact。
5. **Exception-based human input**：只有阻塞、风险、歧义或重大取舍时才询问用户。
6. **Dynamic replanning**：任务图必须能随执行过程中出现的信息变化；Main Agent 必须持续评估是否需要动态新建子任务，而不是只在启动时拆解一次。
7. **Evidence-based completion**：完成任务必须有产物和验证证据，不能只依赖 Agent 的文字结论。
8. **Bounded autonomy**：Main Agent 在预算、权限、风险和范围边界内自主行动。
9. **Recoverable by design**：会话、计划版本、产物和事件都可恢复、可审计。
10. **Progressive disclosure**：简单任务保持简单，复杂任务才展开画布。

## 6. 用户角色与核心场景

### 6.1 用户角色

| 角色 | 职责 | 典型操作 |
| --- | --- | --- |
| Goal Owner | 定义目标、边界和验收标准 | 输入目标、补充约束、回答关键问题、最终验收 |
| Reviewer | 对高风险产物进行审核 | 批准 Schema 变更、代码合并、生产操作 |
| Operator | 管理 Workspace 运行环境 | 配置 StepCode、模型、权限、存储和预算 |
| Viewer | 只读观察执行过程 | 查看画布、会话、产物和事件 |

MVP 以 Goal Owner 为核心，Reviewer 和 Operator 可以是同一人。

### 6.2 核心场景

#### 场景 A：数仓代码开发

用户目标：完成订单数仓代码，保证数据正确性，不修改生产环境。

Main Agent 需要：

- 阅读仓库、现有代码、Schema 和项目规范。
- 拆解为 Schema 确认、ODS、DWD、质量校验、汇总交付等任务。
- 让无依赖任务并行执行。
- 发现主键重复、口径冲突或数据异常时创建 Issue/Fix Branch。
- 在涉及业务口径或生产风险时请求用户决策。
- 运行测试和校验，交付代码、报告和风险说明。

#### 场景 B：数据分析

用户目标：分析最近订单下滑的原因。

Main Agent 需要：

- 拆解为数据提取、质量检查、趋势、渠道、用户等 Part。
- 判断 Part 之间的数据依赖。
- 让独立 Part 并行执行。
- 在数据质量任务完成后启动汇总任务。
- 发现数据缺失时创建数据问题支线，并决定是否阻塞汇总。
- 输出结论、证据、数据 caveat 和后续建议。

#### 场景 C：软件功能研发

用户目标：为系统增加一个导出功能，并补齐测试。

Main Agent 需要：

- 阅读现有架构和类似实现。
- 拆解为接口、实现、测试、文档等任务。
- 识别文件冲突和共享模块依赖。
- 在实现过程中创建 Review 或 Fix Branch。
- 最终运行检查并交付变更摘要。

#### 场景 D：问题排查

用户目标：排查某个定时任务失败原因并修复。

Main Agent 需要：

- 收集日志、配置和最近变更。
- 拆解为现象确认、日志分析、假设验证、修复、回归。
- 对多个假设并行调查。
- 将验证结果作为产物供后续任务使用。
- 高风险修复请求人工确认。

## 7. 产品概念与核心体验

### 7.1 用户旅程

```text
输入目标
  → Main Agent 分析项目与环境
  → 判断复杂度
  → 自动生成 Plan v1
  → 自动派发子会话
  → 实时观察任务图
  → Main Agent 处理阻塞、支线和重规划
  → 必要时请求用户输入
  → 验证产物
  → 交付结果
```

### 7.2 画布的自动生成

画布不应要求用户从空白开始搭建。

- 初始只显示 Goal Node。
- Main Agent 完成初步分析后，自动展开 Task Node。
- 依赖关系由 Main Agent 推断并绘制。
- 执行过程中自动增加 Issue、Branch、Review 和 Artifact。
- 每次显著计划变化生成新的 Plan Version。
- 简单目标可以始终只有一个节点，不强制展示复杂图。

### 7.3 用户干预方式

用户干预是“意图”，不是直接修改任务状态：

- 修改目标或增加约束。
- 调整预算、时间或风险偏好。
- 暂停、恢复或取消整个 Workspace。
- 对某个任务发表评论。
- 回答 Human Input Request。
- 批准高风险动作。
- 要求 Main Agent 重新规划。

UI 将这些意图发送给 Main Agent，由它验证并更新计划。

## 8. Main Agent 自治模型

### 8.1 Main Agent 的职责

Main Agent 是 Workspace 的控制会话，负责：

1. 理解目标和约束。
2. 检查项目、代码、数据、工具和运行环境。
3. 评估复杂度并选择执行策略。
4. 拆解任务、定义产物和验收标准。
5. 推断依赖、识别关键路径和可并行部分。
6. 创建并管理子会话。
7. 分配上下文、模型、预算和权限。
8. 监控事件、阻塞、失败和人工请求。
9. 创建 Issue/Branch 并决定影响范围。
10. 在执行过程中持续判断是否需要动态新建子任务，并定义其上下文、产物、依赖和验收标准。
11. 动态重规划、重跑和合并。
12. 验证最终结果并交付。

### 8.2 复杂度评估维度

| 维度 | 说明 |
| --- | --- |
| 范围 | 涉及多少模块、数据表、系统或交付物 |
| 不确定性 | 需求、Schema、环境或方案是否清晰 |
| 依赖深度 | 是否存在长链或跨任务数据依赖 |
| 可并行性 | 有多少工作可以独立推进 |
| 风险 | 是否涉及生产、删除、迁移、外部副作用 |
| 上下文规模 | 是否需要阅读大量代码或数据 |
| 持续时间 | 是单轮任务还是长周期目标 |
| 决策密度 | 是否需要频繁业务或人工决策 |

### 8.3 执行策略选择

| 复杂度 | 推荐策略 |
| --- | --- |
| 低 | 单 Session 直接完成 |
| 中低 | 单 Session 内部步骤，不展开画布 |
| 中 | 2～5 个 Task Node |
| 高 | 多阶段任务图、并行子任务、Checkpoint |
| 长周期 | Goal + 持续重规划 + 定期交付 |

Main Agent 应避免为了可视化而拆任务。任务拆分的收益必须高于协调和上下文成本。

### 8.4 自治级别

Workspace 支持配置自治级别：

- **Conservative**：关键计划和高风险动作需要确认。
- **Balanced**：低风险自主，高风险和重大歧义需要确认。
- **Autonomous**：只在真正阻塞、越界或需要业务决策时询问。

默认建议 Balanced。用户可以通过 Goal Brief 覆盖默认级别。

### 8.5 必须请求人类输入的情况

- 目标或验收标准存在无法自行消解的歧义。
- 多个方案带来重大业务、成本或风险取舍。
- 动作不可逆或影响生产环境。
- 涉及数据删除、Schema 迁移、权限扩大或外部发布。
- 超出预算、时间或范围边界。
- 缺少必要账号、权限或外部依赖。
- 最终结果需要业务验收。

### 8.6 不应打断用户的情况

- 普通代码阅读和局部修改。
- 可逆的沙箱实验。
- 明确的任务拆解和并行调度。
- 低风险重试和支线调查。
- 不影响最终结果的实现细节选择。

### 8.7 执行中动态新建子任务

Main Agent 不能把初次拆解视为最终计划。它必须在每个关键执行节点持续评估：当前工作是否应该拆出一个新的子任务。

#### 触发条件

- 发现现有任务范围过大，已经包含多个可独立验收的交付物。
- 发现新的依赖、模块、数据源或外部系统。
- 某个问题需要独立调查，且不应阻塞主任务。
- 多个假设需要并行验证。
- 某项工作可以独立复用，或需要单独的上下文隔离。
- 当前任务失败，需要换路径重试而不是覆盖原会话。
- 需要增加独立的测试、审查、调研或修复任务。
- 上游产物变化导致新的重跑或补偿工作。

#### 决策标准

Main Agent 新建子任务前必须判断：

1. 是否有清晰、独立的输出和验收标准。
2. 是否与现有任务重复。
3. 拆分收益是否高于协调和上下文成本。
4. 是否能减少阻塞、冲突或上下文膨胀。
5. 是否在预算、并发、权限和风险边界内。
6. 父任务、依赖和产物归属是否明确。

#### 创建流程

1. Main Agent 记录创建原因。
2. 创建 Task Node，并建立 Contains、BranchedFrom 或 DependsOn 关系。
3. 生成 Task Brief、Context Packet 和验收标准。
4. 更新 Plan Version。
5. 满足依赖和权限后自动派发子会话。
6. 将新任务加入画布、事件流和关键路径计算。
7. 任务完成后回收产物，并按需合并、重跑或关闭支线。

#### 人工介入原则

- 低风险、可逆、边界清晰的新子任务由 Main Agent 自主创建。
- 新任务显著扩大范围、增加预算、提高风险或改变业务口径时，必须请求人类确认。
- 即使用户不确认，Main Agent 也不能静默创建越界任务；应暂停相关分支并说明影响。

## 9. 核心对象模型

| 对象 | 说明 | 关键字段 |
| --- | --- | --- |
| Workspace | 一个长期项目空间 | id、name、rootPath、goal、status、policy、budget、createdAt |
| Goal | 用户定义的最终目标 | objective、successCriteria、nonGoals、constraints、acceptance |
| PlanVersion | Main Agent 某一次计划快照 | id、version、reason、graph、createdAt、supersedes |
| TaskNode | 可独立执行和验收的工作单元 | id、type、title、brief、state、health、parentId、sessionIds、artifactIds |
| Dependency | 任务之间的有向依赖 | id、fromTaskId、toTaskId、kind、contract、required |
| SessionRef | Task 与 StepCode Session 的关联 | id、taskId、stepSessionId、mode、model、status、runtimePid |
| Artifact | 可版本化的输入或输出 | id、type、uri、version、producerTaskId、schema、summary、hash |
| ContextPacket | 显式传递给子任务的上下文 | id、version、goalRefs、constraints、artifactRefs、decisions、snippets |
| Decision | 已确认的决策或假设 | id、statement、rationale、source、affectedTaskIds、timestamp |
| Issue | Bug、数据问题或阻塞 | id、kind、severity、evidence、impact、status、blockedTaskIds |
| Branch | 从某任务派生的探索或修复支线 | id、originTaskId、reason、status、resultArtifactIds |
| HumanInputRequest | Main Agent 向用户发出的结构化请求 | id、question、options、recommendation、blockingScope、status |
| Checkpoint | 可恢复的执行检查点 | id、planVersion、sessionRefs、artifactRefs、state、createdAt |
| Event |  Workspace 内不可变事实事件 | id、type、taskId、payload、timestamp、visibility |

### 9.1 Task 与 Session 的关系

- Task 是产品对象，Session 是执行对象。
- 一个 Task 可以有多个 Session：首次执行、重试、分支、恢复。
- 一个 Main Control Session 属于 Workspace，不绑定单个 Task。
- 子 Session 默认绑定一个 Task。
- UI 不能通过 Session 文本反推 Task 状态，状态以结构化事件和产物为准。

### 9.2 Plan Version 的意义

Main Agent 每次显著改变任务图时创建新 Plan Version：

- 初次拆解。
- 新增或删除任务。
- 修改依赖。
- 创建或关闭支线。
- 因产物变化触发重跑。
- 用户增加重大约束。

画布可以展示“Plan v3：因订单主键问题新增 Fix Branch”。

## 10. 任务图、依赖与并行

### 10.1 关系类型

| 关系 | 含义 | 是否阻塞 |
| --- | --- | --- |
| Contains | Goal/Phase 包含子任务 | 否，仅用于层级 |
| DependsOn | B 必须等待 A 完成 | 是 |
| Consumes | B 消费 A 的指定版本产物 | 是 |
| Blocks | Issue 阻塞指定任务 | 是 |
| Informs | 软依赖，仅提供信息 | 否 |
| BranchedFrom | Branch 源于某任务 | 否 |
| Approves | 人工审批点 | 是 |

MVP 至少支持 Contains、DependsOn、Consumes、Blocks、BranchedFrom。

### 10.2 依赖契约

DependsOn 不应只有一条线，还应包含：

- 依赖类型。
- 输入产物及版本。
- 完成标准。
- 是否允许部分完成。
- 失败时的传播策略。
- 是否允许下游带 caveat 继续。

### 10.3 并行规则

Main Agent 并行任务时必须考虑：

- 是否读写同一文件。
- 是否依赖同一未确认 Schema。
- 是否共享有限外部资源。
- 是否会超出模型并发或预算。
- 合并冲突是否可控。

存在写冲突的任务应串行、使用隔离 worktree，或由 Main Agent 合并。

### 10.4 关键路径与阻塞

Workspace 应计算：

- 当前关键路径。
- 被阻塞任务集合。
- 可立即执行的 Ready 任务。
- 因产物过期而 Stale 的任务。
- 需要人工输入的任务。

进度不使用简单平均值，而是综合关键路径、验收项、阻塞和风险。

## 11. 上下文与记忆模型

### 11.1 上下文分层

| 层 | 内容 | 共享范围 |
| --- | --- | --- |
| Goal Context | 目标、成功标准、非目标、约束 | 全 Workspace |
| Project Context | 仓库结构、规范、环境、数据 Schema | 按权限和任务需要 |
| Task Context | 任务说明、输入、验收、局部约束 | 单个 Task |
| Execution Context | 完整会话、工具调用、调试过程 | 单个 Session |
| Shared Blackboard | 产物、决策、Issue、关键结论 | 显式发布后共享 |

### 11.2 Context Packet

Context Packet 是 Main Agent 传给子任务的唯一正式上下文包：

```text
contextPacketId
version
goalRefs
projectRefs
artifactRefs
decisionRefs
constraints
assumptions
relevantSnippets
```

它必须可版本化、可审计、可重建。

### 11.3 上下文传播规则

- 父任务向子任务发送显式 Context Packet。
- 子任务向父任务返回 Task Result，不默认回传完整 transcript。
- 兄弟任务优先通过 Artifact 协作。
- Main Agent 可以按需读取子会话细节，但细节不自动进入其他任务。
- 上游产物版本变化时，下游 Context Packet 标记为 stale。
- 人工回答转成 Decision，并只影响相关任务。

### 11.4 隐私与最小化

- 不跨任务传播密钥、凭据和敏感原始数据。
- Artifact 可以包含访问控制和脱敏策略。
- Context Packet 记录引用和摘要，不默认复制大文件。
- UI 展示遵循 Workspace 权限。

## 12. 主任务、子任务与人类协作协议

### 12.1 Task Brief

Main Agent 派发任务时发送：

```text
taskId
objective
inputs
constraints
outputContract
acceptanceCriteria
dependencies
budget
permissions
contextPacketId
```

### 12.2 Task Result

子任务完成后返回：

```text
taskId
status
summary
artifactRefs
evidence
issues
assumptions
decisions
requests
usage
```

`status` 可取：completed、completed_with_issues、blocked、failed、canceled。

### 12.3 Issue Report

子任务发现问题时上报：

```text
issueId
kind
severity
summary
evidence
impactedTaskIds
suggestedAction
blocking
```

Main Agent 决定是否创建 Issue Node、Fix Branch 或 Human Input Request。

### 12.4 Human Input Request

```text
requestId
question
context
options
recommendation
impact
blockingScope
defaultBehavior
deadline
status
```

状态：pending、answered、dismissed、expired、canceled。

回答后自动生成 Decision，并恢复受影响任务。

### 12.5 Replan Event

```text
planVersion
reason
addedTaskIds
removedTaskIds
changedDependencies
staleTaskIds
resumedTaskIds
```

画布和事件流都依赖该协议解释计划变化。

## 13. 状态机

### 13.1 Task 生命周期

```text
Planned → Ready → Running → Waiting → Review → Done
                         ↓          ↓
                    Failed ←──────┘
                         ↓
                     Canceled
```

| 状态 | 含义 |
| --- | --- |
| Planned | 已被 Main Agent 识别，尚未满足启动条件 |
| Ready | 输入、依赖和权限满足，可以执行 |
| Running | 子会话正在执行 |
| Waiting | 等待依赖、人工输入、审批、预算或外部资源 |
| Review | 产物已生成，等待验证或人工审核 |
| Done | 验收标准已满足 |
| Failed | 无法在当前条件下完成 |
| Canceled | 被用户或 Main Agent 取消 |

### 13.2 健康度

- On Track
- At Risk
- Blocked
- Failed

健康度与生命周期分离。Running 任务也可能 At Risk，Waiting 任务也可能健康。

### 13.3 Waiting Reason

Waiting 必须携带明确原因：

- dependency
- human_input
- approval
- budget
- external_resource
- stale_input
- conflict

### 13.4 Workspace 状态

- Draft
- Planning
- Running
- Paused
- WaitingForHuman
- Reviewing
- Completed
- Failed
- Canceled

### 13.5 Human Input Request 状态

- Pending
- Answered
- Dismissed
- Expired
- Canceled

## 14. 动态支线与重规划

### 14.1 支线类型

| 类型 | 触发原因 | 结果 |
| --- | --- | --- |
| Investigation Branch | 需要验证多个假设 | 结论和证据 |
| Fix Branch | 发现 Bug 或数据问题 | 修复产物 |
| Research Branch | 方案或 API 不明确 | 调研报告 |
| Review Branch | 高风险产物需要独立检查 | 审核意见 |
| Recovery Branch | 原任务失败需要换路径 | 替代方案 |

### 14.2 Bug/数据问题流程

1. 子任务提交 Issue Report。
2. Main Agent 评估影响范围。
3. 创建 Issue Node，并标记被阻塞任务。
4. 判断是否创建 Fix/Investigation Branch。
5. 无关任务继续执行。
6. 支线产物通过 Review 后合并。
7. 上游产物版本升级。
8. 下游任务标记 Stale。
9. Main Agent 生成新 Plan Version 并决定重跑范围。

### 14.3 Stale 传播

Artifact 版本变化时：

- 直接消费者标记 Stale。
- 传递消费者递归标记 Stale。
- Main Agent 决定自动重跑、人工确认或带 caveat 继续。
- UI 展示失效原因和影响链路。

### 14.4 合并

Main Agent 负责合并，不默认自动合并：

- 代码合并需要检查冲突和测试。
- 数据口径合并需要 Decision 支持。
- 方案合并需要比较证据和成本。
- 高风险合并需要人工 Review。

## 15. 画布与交互设计

### 15.1 页面结构

```text
+----------------------------------------------------------------+
| Goal Summary        Plan Version        Budget        [Pause]   |
+-------------------+--------------------+----------------------+
| Workspaces        | Canvas             | Inspector           |
| Sessions          |                    |                      |
|                   | [Goal]             | Brief                |
| - Project A       |    |               | Context              |
| - Session 1       |    +-- [Task A]    | Dependencies         |
| - Session 2       |    +-- [Task B]    | Session              |
|                   |    |      |       | Artifacts            |
|                   |    +-- [Issue]    | Events               |
|                   |           |       | Human Input          |
|                   |      [Fix Branch] |                      |
+-------------------+--------------------+----------------------+
```

### 15.2 节点视觉

节点应表达：

- 类型：Goal、Task、Issue、Branch、Review、Join。
- 生命周期状态。
- 健康度。
- 当前 Session 和模型。
- 产物数量。
- 阻塞原因。
- 是否需要人工输入。
- 最近更新时间。

颜色以状态为主，形状以类型为主，避免仅靠颜色表达信息。

### 15.3 边视觉

- Contains：实线层级边。
- DependsOn/Consumes：方向箭头。
- Blocks：红色阻塞边。
- Informs：虚线。
- BranchedFrom：支线曲线。
- 数据流边可显示 Artifact 名称和版本。

### 15.4 Inspector

选中节点后展示：

- 任务说明和验收标准。
- Context Packet。
- 依赖上下游。
- Session 列表和实时输出。
- Artifact 列表。
- Issue 和 Decision。
- 事件时间线。
- 人工输入请求。
- Main Agent 的规划理由。

### 15.5 核心交互

- 点击节点：选中并打开 Inspector。
- Focus：聚焦当前节点相关子图。
- 展开/折叠：按层级或 Phase 折叠。
- 评论：作为 User Intent 发送给 Main Agent。
- Pause/Resume：控制整个 Workspace 或单个任务。
- Retry：请求 Main Agent 评估并重跑。
- Fork：请求 Main Agent 创建支线，而非 UI 直接复制状态。
- Merge：打开产物对比和审批界面。

### 15.6 可访问性

- 状态不能只靠颜色。
- 支持键盘导航。
- 画布之外提供列表视图。
- 所有关键状态有文本说明。
- 实时更新支持减少动画偏好。

## 16. 典型用户旅程

### 16.1 数仓开发旅程

1. 用户输入：“完成订单数仓代码，保证数据正确性，不碰生产环境。”
2. Main Agent 读取仓库、Schema 和规范。
3. 画布生成 Plan v1：Schema、ODS、DWD、质量、汇总。
4. Main Agent 启动可并行任务。
5. DWD 发现主键重复，提交 Issue Report。
6. 画布自动出现 Issue 和 Fix Branch。
7. Main Agent 暂停受影响任务，其他任务继续。
8. 若涉及业务口径，Main Agent 请求用户决策。
9. 用户回答后生成 Decision，Main Agent 更新 Plan v2。
10. Fix 合并，质量任务重跑。
11. Main Agent 验证测试和产物，Workspace 进入 Completed。
12. 用户收到交付摘要、代码、报告和风险说明。

### 16.2 数据分析旅程

1. 用户输入：“分析最近订单下滑原因。”
2. Main Agent 拆解为提取、质量、趋势、渠道、用户和汇总。
3. 提取任务产出 Dataset Artifact。
4. 质量、趋势、渠道任务并行消费 Dataset。
5. 质量任务发现缺失数据，创建 Issue。
6. Main Agent 决定汇总任务等待，其他分析继续。
7. 用户补充业务背景或接受 caveat。
8. 汇总任务生成结论和证据。
9. Main Agent 标记结论的数据限制，完成交付。

## 17. 功能需求

### 17.1 P0：MVP 必须具备

| ID | 功能 | 需求说明 |
| --- | --- | --- |
| FR-001 | Workspace 管理 | 创建、查看、暂停、恢复、归档和删除 Workspace |
| FR-002 | Goal Brief | 用户输入目标、成功标准、约束、预算和自治级别 |
| FR-003 | Main Agent 会话 | 每个 Workspace 拥有一个持久化 Control Session |
| FR-004 | 自动复杂度评估 | Main Agent 输出复杂度、策略和拆解理由 |
| FR-005 | 自动任务拆解 | 根据目标自动创建 Task Node 和 Plan Version |
| FR-006 | 依赖推断 | Main Agent 创建 DependsOn、Consumes、Blocks 等关系 |
| FR-007 | 子会话派发 | 通过 StepCode RPC/SDK 启动、监控和停止子会话 |
| FR-008 | 并行调度 | 在预算、并发和冲突约束下并行执行 Ready 任务 |
| FR-009 | Context Packet | 创建、版本化并传递显式上下文包 |
| FR-010 | Artifact 管理 | 登记、版本化、引用和展示任务产物 |
| FR-011 | Task Result | 接收结构化任务结果、证据、问题和用量 |
| FR-012 | Issue/Branch | 根据 Issue Report 自动创建问题和支线 |
| FR-013 | 动态重规划 | 生成新 Plan Version、标记 Stale 并恢复任务 |
| FR-014 | Human Input Request | 创建结构化人工请求，回答后生成 Decision 并恢复 |
| FR-015 | 实时事件 | 通过 WebSocket 推送任务、会话、工具和计划事件 |
| FR-016 | 画布视图 | 展示 Goal、Task、Issue、Branch、依赖和关键路径 |
| FR-017 | Inspector | 展示任务上下文、Session、Artifact、Issue 和事件 |
| FR-018 | 会话管理 | 查看、恢复、切换、重试和取消 Session |
| FR-019 | 暂停与取消 | 支持 Workspace 和 Task 级暂停、恢复、取消 |
| FR-020 | 审计日志 | 记录计划变化、人工决策、权限和关键操作 |
| FR-021 | StepCode 适配器 | 封装 RPC/SDK stdio 协议和 Session 生命周期 |
| FR-022 | 基础权限 | Workspace 访问、工具权限和高风险审批边界 |
| FR-023 | 动态新建子任务 | Main Agent 在执行中持续评估并自主创建新的 Task Node，自动补充 Brief、Context、依赖、验收标准和 Plan Version；越界任务请求人工确认 |
| FR-024 | 导入外部会话 | 从 Claude Code / OpenCode 读取当前 Workspace 目录下的历史会话，选择后导入为已完成节点，并可在原历史基础上继续对话 |

### 17.2 P1：增强能力

| ID | 功能 | 需求说明 |
| --- | --- | --- |
| FR-101 | 关键路径分析 | 自动计算并高亮关键路径 |
| FR-102 | 预算管理 | Token、成本、时间和并发预算配置与告警 |
| FR-103 | 模型策略 | 按任务类型分配模型和 thinking level |
| FR-104 | Checkpoint 恢复 | 从计划、会话和产物检查点恢复执行 |
| FR-105 | 产物对比 | 代码、Schema、报告等产物版本对比 |
| FR-106 | 高级过滤 | 按状态、类型、模型、标签和健康度过滤 |
| FR-107 | 列表视图 | 画布之外的任务列表和甘特视图 |
| FR-108 | 模板 | 数仓、数据分析、研发等目标模板 |
| FR-109 | 通知 | 阻塞、人工请求、预算和完成通知 |
| FR-110 | 导出 | 导出 Plan、事件、交付报告和会话 HTML |

### 17.3 P2：后续能力

| ID | 功能 | 需求说明 |
| --- | --- | --- |
| FR-201 | 多人协作 | 评论、@成员、共享 Review |
| FR-202 | 组织权限 | 团队空间、角色和审计 |
| FR-203 | 跨 Workspace 依赖 | 跨项目任务和产物引用 |
| FR-204 | 自定义编排策略 | 用户或组织定义拆解和调度策略 |
| FR-205 | 高级工作流模板 | 可复用、版本化的任务图模板 |
| FR-206 | 自动复盘 | 从执行事件生成项目和 Agent 绩效复盘 |

## 18. 非功能需求

### 18.1 可靠性

- Workspace 状态必须持久化，刷新和重启后可恢复。
- StepCode 子进程崩溃不能丢失任务图和已登记产物。
- 事件至少投递一次，消费者必须幂等。
- 长任务支持 Checkpoint 和手动恢复。
- 删除和取消必须确认影响范围，不得静默丢失执行事实。

### 18.2 性能

- 单 Workspace 建议支持至少 50 个 Task Node、100 个 Session 记录。
- 画布首屏可交互时间目标小于 2 秒。
- 实时事件端到端延迟目标小于 500ms。
- 大 Artifact 不直接进入 Context Packet，只传引用和摘要。
- 长会话列表虚拟化，避免一次渲染全部记录。

### 18.3 安全

- StepCode 凭据由 Workspace 安全存储或由用户本地 StepCode 持有。
- Web 端不直接暴露 Provider API Key。
- 工具权限沿用 StepCode 的权限体系，Workspace 不绕过审批。
- 高风险动作必须走 StepCode permission 和 Workspace policy 双层校验。
- Artifact 和 Context Packet 支持脱敏与访问控制。
- 所有外部输入按不可信数据处理。

### 18.4 隐私

- 不默认跨 Workspace 共享 Session、Context 或 Artifact。
- 日志不记录密钥、Token 和完整敏感环境变量。
- 用户可以删除 Workspace 及其派生数据。
- 删除策略需明确本地文件和远程产物的处理方式。

### 18.5 可观测性

- 记录任务状态转换、计划版本、依赖变化和人工请求。
- 记录每个 Session 的模型、用量、延迟和失败原因。
- 提供 Workspace 级事件时间线。
- 关键失败必须可定位到 Task、Session、Tool Call 或 Artifact。

### 18.6 成本

- Main Agent 应优先复用已有上下文和产物，避免重复读取。
- 简单任务不强制拆分子 Agent。
- 并行任务受并发和预算限制。
- 支持按 Workspace、Task 和 Session 统计 Token 与成本。
- 对重复失败和无效重试设置上限。

### 18.7 可维护性

- Workspace 与执行引擎通过稳定的 Harness 适配层通信，默认引擎为 StepCode。
- 不依赖 StepCode 内部 `dist` 路径。
- 任务图、上下文和事件协议独立版本化。
- 支持替换执行引擎，不被单一 UI 或数据库绑定。

## 19. 执行引擎解耦架构

### 19.1 边界划分

| 能力 | 执行引擎（Harness） | Step Workspace |
| --- | --- | --- |
| Agent Loop | 负责 | 不实现 |
| 模型调用与 Provider | 负责 | 不实现 |
| 工具执行与权限 | 负责 | 不绕过，只呈现和请求审批 |
| Session 持久化 | 负责 JSONL | 保存 SessionRef 和索引 |
| 任务拆解与规划 | 提供执行能力 | Main Agent 负责 |
| 任务图与依赖 | 不负责 | 负责 |
| Context Packet | 提供消息和上下文机制 | 负责编排和版本化 |
| Artifact Registry | 提供文件和执行产物 | 负责登记、版本和引用 |
| 子会话生命周期 | 提供 RPC/SDK | Workspace Host 负责管理 |
| 人工输入请求 | 提供 dialog/permission 通道 | 负责产品化请求和 Decision |
| Web 画布 | 不负责 | 负责 |

### 19.2 集成模式

#### 默认：StepCode RPC 子进程

Workspace Backend 为每个 Session 启动一个：

```bash
step --mode rpc --include-live-events ...
```

通过 JSONL 发送命令、接收事件。优点是边界清晰、稳定、易替换执行引擎。

#### OpenCode HTTP + SSE

连接一个已经在运行的 `opencode serve` 实例，通过 HTTP 创建和驱动会话，通过 `/event` SSE 流读取事件，不引入 SDK 依赖，也不为每个回合启动子进程。

#### P1：SDK stdio

使用长度前缀协议承载更丰富的 Session 和工具协商，适合长期 Web Host。

#### P2：In-process SDK

Workspace Backend 直接导入 `@step-harness/coding-agent`，减少进程开销，但耦合更高，作为可选模式。

### 19.3 架构图

```text
+-------------------------------+
| Web Frontend                 |
| Canvas / Inspector / Chat     |
+---------------+---------------+
                | REST + WebSocket
+---------------+---------------+
| Workspace Backend            |
| Goal / Plan / Task Graph      |
| Context / Artifact / Decision |
| Scheduler / Policy / Audit    |
+-------+--------------+--------+
        |              |
        |              +--> Artifact Store / Database
        |
+-------+--------------------------------------+
| Harness Registry                             |
| 默认引擎选择 + 按节点选择适配器               |
| StepCode Adapter  |  OpenCode Adapter          |
| RPC / JSONL       |  HTTP + SSE                |
+-------+--------------------------------------+
        |
+-------+--------------------------------------+
| 执行引擎 Runtime                              |
| Main Control Session + Child Sessions        |
| Agent Loop / Tools / Providers / Permissions |
+----------------------------------------------+
```

### 19.4 解耦原则

- Workspace 只依赖各引擎的公开协议或 SDK，不依赖内部源码路径。
- 各引擎不需要理解 Task Graph、Context Packet 或 Artifact Registry。
- Main Agent 是 Workspace 内的控制会话，不是某个引擎核心的新 Loop。
- 所有引擎事件在适配层归一化为 Workspace 事件，运行时和 Main Agent 不感知引擎差异。
- 子任务由 Workspace Host 统一派发，避免递归 fan-out。
- 新增引擎只需实现 `HarnessAdapter`，不改动运行时、画布或事件模型。

### 19.5 当前约束与适配

当前 StepCode 子代理 fan-out 为一层。因此：

- Workspace Host 是唯一编排器。
- Main Control Session 可以请求 Host 创建子 Session。
- 子 Session 不直接创建孙 Session。
- 子 Session 发现问题时提交 Issue Report，由 Host/Main Agent 创建新支线。

如果需要更深层编排，应在 Workspace Host 层实现，而不是依赖子 Agent 递归。

## 20. 系统模块

| 模块 | 职责 |
| --- | --- |
| Web App | 画布、Inspector、会话、人工请求、目标输入 |
| API Gateway | REST、WebSocket、认证、校验、限流 |
| Workspace Service | Workspace、Goal、成员和生命周期 |
| Plan Service | Plan Version、Task Graph、依赖、关键路径 |
| Orchestrator | Ready 队列、并发、预算、暂停、取消、重试 |
| Agent Adapter | StepCode RPC/SDK 协议和进程生命周期 |
| Context Service | Context Packet、Decision、假设和引用 |
| Artifact Service | 产物登记、版本、哈希、访问和过期 |
| Event Service | 事件存储、推送、重放和审计 |
| Human Input Service | 请求、回答、过期、Decision 转换 |
| Policy Service | 自治级别、风险、权限和审批策略 |
| Scheduler | Checkpoint、恢复、定时检查和重规划 |
| Notification Service | 阻塞、审批、预算和完成通知 |

## 21. 数据模型

### 21.1 核心关系

```text
Workspace 1---1 Goal
Workspace 1---N PlanVersion
PlanVersion 1---N TaskNode
TaskNode N---N TaskNode (Dependency)
TaskNode 1---N SessionRef
TaskNode N---N Artifact
TaskNode 1---N ContextPacket
Workspace 1---N Decision
TaskNode 1---N Issue
Issue 0---1 Branch
Workspace 1---N HumanInputRequest
Workspace 1---N Event
Workspace 1---N Checkpoint
```

### 21.2 Workspace

```text
id
name
rootPath
goalId
status
autonomyLevel
policy
budget
createdBy
createdAt
updatedAt
archivedAt
```

### 21.3 TaskNode

```text
id
workspaceId
planVersionId
parentId
type
title
brief
state
health
waitingReason
acceptanceCriteria
outputContract
contextPacketId
sessionIds
artifactIds
createdAt
updatedAt
startedAt
completedAt
```

### 21.4 Dependency

```text
id
workspaceId
fromTaskId
toTaskId
kind
required
artifactContract
versionConstraint
failurePolicy
```

### 21.5 Artifact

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

### 21.6 Event

```text
id
workspaceId
planVersionId
taskId
sessionId
type
payload
visibility
timestamp
```

Event 是追加式事实，不被后续状态覆盖。

## 22. API 与事件契约

### 22.1 REST API 建议

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/workspaces` | 创建 Workspace |
| GET | `/workspaces` | 列出 Workspace |
| GET | `/workspaces/:id` | 获取 Workspace |
| POST | `/workspaces/:id/goal` | 提交或更新 Goal Brief |
| POST | `/workspaces/:id/pause` | 暂停 |
| POST | `/workspaces/:id/resume` | 恢复 |
| POST | `/workspaces/:id/replan` | 请求 Main Agent 重规划 |
| GET | `/workspaces/:id/plan` | 获取当前 Plan Version |
| GET | `/workspaces/:id/tasks` | 获取任务列表 |
| GET | `/workspaces/:id/tasks/:taskId` | 获取任务详情 |
| GET | `/workspaces/:id/artifacts` | 获取产物 |
| GET | `/workspaces/:id/events` | 获取事件 |
| POST | `/workspaces/:id/human-inputs/:requestId/answer` | 回答人工请求 |
| POST | `/workspaces/:id/tasks/:taskId/retry` | 请求重试 |
| POST | `/workspaces/:id/tasks/:taskId/cancel` | 请求取消 |

### 22.2 WebSocket 事件

```json
{
  "id": "evt_123",
  "type": "task.state_changed",
  "workspaceId": "ws_123",
  "planVersionId": "plan_3",
  "taskId": "task_123",
  "timestamp": "2026-11-30T12:00:00.000Z",
  "payload": {
    "from": "running",
    "to": "waiting",
    "reason": "human_input"
  }
}
```

事件类型至少包括：

- workspace.state_changed
- plan.created
- plan.replanned
- task.created
- task.state_changed
- task.health_changed
- session.started
- session.progress
- session.settled
- artifact.created
- artifact.versioned
- artifact.staled
- issue.created
- branch.created
- branch.merged
- human_input.requested
- human_input.answered
- decision.recorded
- budget.threshold_reached

### 22.3 Harness 契约
Workspace 通过 `@step-workspace/harness` 访问执行引擎。一个部署可注册多个引擎，注册顺序的第一位是新会话的默认引擎。

```text
interface HarnessAdapter {
  id: "stepcode" | "opencode";
  name: string;
  startSession(options): Promise<HarnessSessionHandle>;
  healthCheck(): Promise<{ ok: boolean; version?: string; message?: string }>;
}

interface HarnessSessionHandle {
  id: string;
  send({ type: "prompt", text } | { type: "abort" }): Promise<void>;
  subscribe(listener: (event: HarnessEvent) => void): () => void;
  close(): Promise<void>;
}
```

上层只消费归一化事件，不感知引擎协议：

```text
{ type: "assistant_message", text }
{ type: "tool_start", toolName }
{ type: "tool_end", toolName, isError }
{ type: "settled" }
{ type: "failed", message }
```

引擎选择：

- `WORKSPACE_HARNESS` 取 `stepcode`（默认）或 `opencode`，决定新会话使用哪个引擎；非法取值在启动时报错。
- `CanvasNode.harness` 记录节点使用的引擎，`CanvasNode.harnessSessionId` 记录引擎侧会话 ID。子会话继承父节点的引擎，追问沿用节点自身的引擎。
- 导入节点按 `origin.provider` 推断引擎：`opencode` 导入为 `opencode`，其余为 `stepcode`。
- 旧数据在加载时迁移：缺失 `harness` 的节点按上述规则补全，`stepSessionId` 改名为 `harnessSessionId` 后删除。
- 引擎未在当前部署注册时，请求该节点会明确报错，不回退到默认引擎。

OpenCode 相关环境变量：

| 变量 | 含义 |
| --- | --- |
| `OPENCODE_SERVER_URL` | `opencode serve` 地址，默认 `http://127.0.0.1:4096` |
| `OPENCODE_MODEL` | 默认模型，格式 `provider/model` |
| `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD` | 可选 Basic Auth；密码存在时 Adapter 与历史导入客户端统一携带认证 |
| `OPENCODE_PERMISSION_MODE` | `allow` 时自动允许工具授权请求，默认 `deny`；Desktop 插件模式仍使用 OpenCode 原生权限确认 |

上层不直接依赖 JSONL 细节。独立 Host 的 OpenCode 历史导入优先使用 V2 HTTP API；仅当 API 不可用时回退到既有只读 SQLite 快照，不扩大直接数据库读取范围。

### 22.4 Main Agent 编排工具契约

Main Agent 需要一组 Workspace 工具，而不是直接操作数据库：

```text
inspect_workspace
assess_complexity
create_plan
create_task
update_task
add_dependency
dispatch_session
send_context
request_human_input
create_issue
create_branch
merge_branch
mark_artifact
replan
verify_completion
```

这些工具由 Workspace Host 实现，Main Agent 通过 Tool Call 使用。

### 22.5 会话画布节点标题

- `CanvasNode.title` 是画布节点和 Inspector 显示的单行标题，最长 80 字符。
- `CanvasNode.titleSource` 取 `prompt`、`import`、`agent` 或 `user`；旧数据缺失时按是否有 `origin` 分别视为 `prompt` 或 `import`。
- 手动改名：`PATCH /api/workspaces/:id/nodes/:nodeId/title`，body `{ title: string }`，返回 `{ node }`，并写入 `canvas.node_renamed` 事件；改名后 `titleSource = "user"`。
- 新建节点的初始标题取提示词首行，`titleSource = "prompt"`。首个回合完成后，如果 Agent 结构化输出包含非空 `title` 且标题仍为 `prompt` 来源，Host 自动替换并标记 `titleSource = "agent"`。
- 导入节点使用来源会话标题，`titleSource = "import"`；用户手动改名后同样变为 `user`。
- Agent 自动标题不会覆盖 `user` 或 `import` 来源的标题。

## 23. 安全、权限与人工审批

### 23.1 双层权限

Workspace 不替代 StepCode 权限，而是增加产品层边界：

1. **Workspace Policy**：允许哪些工具、哪些路径、哪些外部动作、预算和自治级别。
2. **StepCode Permission**：具体工具调用时的 Ask / Approve / Full Access 和危险命令确认。

两层都必须允许，动作才能执行。

### 23.2 风险分级

| 级别 | 示例 | 默认行为 |
| --- | --- | --- |
| Low | 读文件、搜索、本地测试 | 自主执行 |
| Medium | 修改代码、运行脚本、创建分支 | Balanced 下自主，Conservative 下确认 |
| High | 生产部署、Schema 迁移、删除数据、发布网站 | 必须人工确认 |
| Critical | 权限扩大、凭据访问、不可逆批量操作 | 默认禁止或显式授权 |

### 23.3 人工审批

审批请求必须包含：

- 动作和影响范围。
- 相关 Task、Session 和 Artifact。
- Main Agent 的推荐。
- 不执行的影响。
- 可逆性和回滚方式。

审批结果写入 Decision 和 Event，供审计和恢复使用。

## 24. 技术选型建议

以下是建议，不构成 MVP 的强制约束。

| 层 | 建议 |
| --- | --- |
| Web 前端 | React + TypeScript + Vite |
| 画布 | React Flow 或同类图编辑器 |
| 状态管理 | TanStack Query + 轻量本地状态 |
| 实时通信 | WebSocket |
| Backend | Node.js + TypeScript + Fastify/NestJS |
| 数据库 | MVP 可用 SQLite，生产建议 PostgreSQL |
| 队列 | MVP 可用数据库任务表，规模扩大后引入队列 |
| 对象存储 | 本地文件或 S3 兼容存储 |
| 事件存储 | 追加式 Event 表，支持 cursor 重放 |
| StepCode 集成 | RPC JSONL Adapter |
| 测试 | Vitest + Playwright + faux provider |
| 部署 | Docker Compose 或单机服务 |

## 25. MVP 范围与里程碑

### 25.1 MVP 范围

MVP 验证一个核心闭环：

> 用户输入目标 → Main Agent 自动建图 → 并行执行子任务 → 处理一个 Issue/Branch → 请求一次人工输入 → 交付结果。

必须包含：

- Workspace 和 Goal Brief。
- Main Control Session。
- 自动任务拆解和依赖。
- 2～5 个并行子 Session。
- Context Packet 和 Artifact 引用。
- Issue/Branch 和一次重规划。
- Human Input Request。
- 实时画布和 Inspector。
- 基础审计和恢复。

### 25.2 里程碑

#### M1：概念与协议

- 完成 PRD。
- 确定对象模型、状态机和事件协议。
- 验证 StepCode RPC 能驱动最小任务闭环。

#### M2：Workspace 后端

- Workspace、Goal、Plan、Task、Artifact、Event 持久化。
- StepCode Adapter。
- Main Agent 编排工具。
- 基础调度、暂停、取消和恢复。

#### M3：Web 画布

- 目标输入。
- 自动画布渲染。
- Inspector 和 Session 面板。
- 实时事件。
- Human Input 交互。

#### M4：场景验证

- 数仓代码场景。
- 数据分析场景。
- Bug Branch 和重规划。
- 权限、预算和审计。

#### M5：试用与迭代

- 内部用户试用。
- 收集 Main Agent 拆解质量和人工请求频率。
- 优化上下文、调度和画布体验。

## 26. 验收标准

### 26.1 产品验收

- 用户只需输入 Goal Brief，不需要手动创建 Task 或依赖。
- Main Agent 能根据项目内容生成合理任务图。
- 至少两个独立任务可以并行执行。
- 子任务可以发现 Issue 并触发 Branch。
- Main Agent 能在执行过程中根据新信息动态新建子任务，并自动建立上下文、依赖和验收标准。
- 新建低风险子任务不需要用户手动操作；越界任务会请求人工确认。
- 上游产物变化能标记下游 Stale。
- Main Agent 能在需要时创建 Human Input Request。
- 用户回答后，相关任务能自动恢复。
- 画布、Inspector 和事件流状态一致。
- 刷新页面后 Workspace 能恢复。
- StepCode 凭据和权限没有被 Web 端绕过。

### 26.2 数仓场景验收

- 自动生成 Schema、ODS、DWD、质量、汇总等任务。
- 识别 ODS → DWD → 质量的数据依赖。
- 能并行执行无冲突任务。
- 发现主键重复后创建 Issue/Fix Branch。
- Main Agent 能判断该问题需要独立修复子任务，并动态更新任务图。
- 修复后重跑受影响任务。
- 最终提供代码、测试证据和风险说明。

### 26.3 数据分析场景验收

- 自动拆解多个分析 Part。
- 识别 Dataset → 分析 Part → 汇总的依赖。
- 数据质量任务可以阻塞汇总但不阻塞无关分析。
- 最终结论包含证据和数据 caveat。

## 27. 成功指标

### 27.1 核心指标

- 从 Goal 提交到首个 Plan 生成的成功率。
- 自动拆解任务的人工修改率。
- 并行任务实际加速比。
- Issue/Branch 自动处理成功率。
- Human Input Request 的准确率。
- 最终交付验收通过率。
- Workspace 恢复成功率。

### 27.2 效率指标

- 完成一个复杂目标所需人工操作次数。
- 人工介入次数 / Task 数。
- 平均 Token 和成本。
- 关键路径时长。
- 阻塞等待时长。

### 27.3 质量指标

- 产物可验证率。
- 失败重试率。
- Stale 重跑准确率。
- 错误依赖和循环依赖率。
- 权限绕过事件数，目标为 0。

## 28. 风险与对策

| 风险 | 说明 | 对策 |
| --- | --- | --- |
| 过度拆解 | Task 过多导致协调成本高于收益 | 复杂度评估、最小任务数、并行收益判断 |
| 上下文膨胀 | 多 Agent 复制大量 transcript | Context Packet、Artifact 引用、按需读取 |
| 计划反复变化 | 画布不稳定，用户无法理解 | Plan Version、变更原因、关键路径稳定策略 |
| 人工请求过多 | 破坏自主体验 | 风险分级、批量提问、推荐选项、自治级别 |
| 人工请求过少 | Agent 越权或做出错误业务决策 | Policy、审批边界、审计和回滚 |
| 并发冲突 | 多 Session 修改同一文件或资源 | Worktree、文件锁、串行约束、Main Agent 合并 |
| 成本失控 | 并行 Agent 消耗大量 Token | 预算、并发限制、模型策略、失败上限 |
| StepCode 协议变化 | Adapter 需要同步升级 | 稳定接口、协议版本、契约测试 |
| 状态不一致 | UI 与 Agent 实际状态不同 | 结构化事件、单一事实源、幂等重放 |
| 恢复困难 | 长任务中断后无法继续 | Checkpoint、SessionRef、Artifact 和 Plan 持久化 |

## 29. 开放问题

1. Workspace 默认自治级别应为 Balanced 还是 Autonomous？
2. Main Agent 的任务拆解是否需要一次轻量 Preview，还是直接执行？
3. Artifact 默认存储在 Workspace 本地、项目仓库还是对象存储？
4. 子 Session 是否默认使用隔离 worktree？
5. 代码合并由 Main Agent 自动完成，还是必须经过 Review Task？
6. 数据口径冲突是否一律请求人工决策？
7. Workspace 是否支持定时检查和长期 Goal？
8. 第一版是否需要多用户，还是先单用户？
9. StepCode RPC 与 SDK stdio 哪个作为首个稳定 adapter？
10. 如何定义“Task 完成”：仅结构化结果，还是必须通过验证 Task？

## 附录 A：数仓任务图示例

```text
[Goal: 完成订单数仓代码]
        |
        +-- [Task: 确认 ODS Schema]
        |        |
        |        +-- Artifact: ods_order_schema v1
        |        |
        +-- [Task: ODS 接入] --consumes--> Schema v1
        |        |
        |        +-- Artifact: ods_order.sql
        |        |
        +-- [Task: DWD 订单加工] --consumes--> ODS Schema
        |        |
        |        +-- Issue: 订单主键重复
        |        |        |
        |        |        +-- [Fix Branch: 清洗重复主键]
        |        |                  |
        |        |                  +-- Artifact: dedup_rule v2
        |        |
        |        +-- Artifact: dwd_order.sql
        |
        +-- [Task: 数据质量校验] --consumes--> DWD + Dedup Rule
        |
        +-- [Task: 汇总交付] --consumes--> Quality Report
```

Plan v2 变化：

- 新增 Issue Node。
- 新增 Fix Branch。
- DWD 进入 Waiting。
- 质量任务标记 Stale。
- Fix 合并后，DWD 和质量任务按新版本重跑。

## 附录 B：数据分析任务图示例

```text
[Goal: 分析订单下滑原因]
        |
        +-- [Part A: 数据提取]
        |        +-- Artifact: orders_dataset v1
        |
        +-- [Part B: 数据质量] --consumes--> Dataset v1
        |        +-- Artifact: quality_report
        |
        +-- [Part C: 趋势分析] --consumes--> Dataset v1
        |        +-- Artifact: trend_report
        |
        +-- [Part D: 渠道分析] --consumes--> Dataset v1
        |        +-- Artifact: channel_report
        |
        +-- [Join: 汇总结论] --consumes--> Quality + Trend + Channel
                 |
                 +-- Artifact: final_analysis
```

若 Part B 发现数据缺失：

- 创建 Data Issue。
- Part C/D 继续执行。
- Join 进入 Waiting。
- Main Agent 请求用户决定补数、缩小范围或带 caveat 继续。

## 附录 C：Task Brief 示例

```yaml
taskId: task_dwd_order
objective: 完成 DWD 订单事实表
inputs:
  - artifact: ods_order_schema
    version: 1
  - artifact: ods_order.sql
    version: 2
constraints:
  - 不修改 ODS 层代码
  - 保留历史订单追踪能力
  - 不在生产环境执行
outputContract:
  artifacts:
    - dwd_order.sql
    - dwd_order_test.sql
  evidence:
    - test_results
    - schema_diff
acceptanceCriteria:
  - 主键唯一
  - 金额字段校验通过
  - 单元测试通过
dependencies:
  - task_ods_schema
budget:
  maxTokens: 120000
contextPacketId: ctx_dwd_v1
```

## 附录 D：Task Result 示例

```yaml
taskId: task_dwd_order
status: completed_with_issues
summary: DWD 主体完成，但发现 ODS 存在重复主键
artifactRefs:
  - dwd_order.sql@3
  - dwd_order_test.sql@1
evidence:
  - test_results: 18 passed
  - schema_diff: docs/dwd_order_schema.diff
issues:
  - issueId: issue_duplicate_order_key
    severity: high
    blocking: true
assumptions:
  - 订单状态以最新状态为准
decisions:
  - decisionId: decision_latest_status
requests:
  - type: human_input
    question: 重复主键是否按最新更新时间保留？
```

## 附录 E：术语表

| 术语 | 定义 |
| --- | --- |
| Workspace | 一个长期项目空间，包含目标、计划、任务、会话和产物 |
| Main Agent | Workspace 的控制 Agent，负责规划、派发、监控、重规划和验收 |
| Goal | 用户定义的最终结果和边界 |
| Task | 有边界、可验收的工作单元 |
| Session | StepCode 中一次可持续、可恢复的 Agent 执行记录 |
| Context Packet | Main Agent 显式传给子任务的版本化上下文 |
| Artifact | 任务产生或消费的代码、数据、报告、Schema 等产物 |
| Plan Version | Main Agent 某一次任务图快照 |
| Issue | Bug、数据异常、阻塞或风险 |
| Branch | 从原任务派生的调查、修复或探索支线 |
| Human Input Request | Main Agent 向用户发出的结构化决策或补充信息请求 |
| Decision | 已确认的决策、假设或业务口径 |
| Checkpoint | 可恢复执行所需的状态快照 |
| Stale | 因上游输入版本变化而需要重新评估或重跑的任务 |

## 附录 F：MVP 最小闭环

```text
1. 用户提交 Goal Brief
2. Main Agent 检查项目
3. 生成 Plan v1
4. 创建 3 个 Task
5. 启动 2 个并行 Session
6. 一个 Session 提交 Issue
7. Main Agent 创建 Fix Branch
8. Main Agent 请求一次人工决策
9. 用户回答，生成 Decision
10. Main Agent 生成 Plan v2
11. Fix 合并，重跑受影响任务
12. 验证产物，Workspace Completed
```

该闭环验证后，再扩展模板、预算、模型策略、Checkpoint 和多人协作。

