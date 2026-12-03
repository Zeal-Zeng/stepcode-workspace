# 后端 API、仓储与运行时分析

> 核验日期：2026-12-01。范围：`apps/server/src`、`packages/contracts/src` 及 server 测试；路径均相对仓库根目录。结论以当前源码为准，不以产品文档中的目标能力替代实现。

## API 清单

### REST

所有 REST 路由均在 `apps/server/src/app.ts` 注册。路径参数只是 TypeScript 类型断言，不做 ID 格式或存在性校验；对象存在性由 `WorkspaceRuntime`/仓储检查。

| 方法与路径 | 请求校验 | 行为与响应 |
| --- | --- | --- |
| `GET /api/workspaces` | 无 | 返回全部 Workspace 摘要，按 `updatedAt` 降序 |
| `POST /api/workspaces` | Zod：非空 `name`、非空 `rootPath`、可选 autonomy 枚举、partial policy；额外要求展开后的 root 为绝对路径 | 创建 Workspace、Policy 与 `workspace.created` 事件；201 |
| `GET /api/workspaces/:id` | 无 body/query schema | 返回完整 `WorkspaceView` 投影 |
| `POST /api/workspaces/:id/goal` | Zod：非空 objective，其余字符串数组可选 | 仅 draft/planning 可修改；Goal version+1，追加 `goal.updated` |
| `POST /api/workspaces/:id/run` | 无 body schema；运行时要求已有 Goal | 同一 Workspace 同时只允许一个 active run；启动 Runner；返回当前 plan/task IDs |
| `POST /api/workspaces/:id/pause` | 无 body schema | Workspace→paused；把 running Task 标为 waiting/approval，但不停止 Runner 或子进程 |
| `POST /api/workspaces/:id/resume` | 无 body schema；要求 paused | Workspace→running 或 waiting_for_human；approval waiting→ready；无 pending input 时调用 Runner.resume |
| `POST /api/workspaces/:id/reset` | 无 body schema；active run 时拒绝 | 触发 Runner.reset（未 await），Workspace→draft；投影清空 Goal、Plan、Task 等 |
| `POST /api/workspaces/:id/human-inputs/:requestId/answer` | Zod：optionId/text/confirmed 至少一个；运行时校验 request 存在、pending、option 属于请求 | 生成 Decision，回答请求，升级 Context，生成 Plan 下一版本，恢复运行并尝试解决关联 Issue |
| `GET /api/workspaces/:id/events?after=N` | Zod：after 必须为十进制数字；再校验 safe integer | 返回 sequence>N 的事件和视图最新 sequence |

证据：`apps/server/src/app.ts:15-50,52-55,109-161`；生命周期约束在 `apps/server/src/runtime.ts:110-241`。

错误处理：`WorkspaceError` 映射自身 statusCode（invalid_input=400、not_found=404、version_conflict=409），ZodError→400，其他异常→500；未知 Workspace 在仓储层抛普通 Error，因此 detail 查询会得到 500 而非 404。证据：`apps/server/src/app.ts:90-107`、`apps/server/src/repository.ts:131-134`、`apps/server/src/errors.ts:13-22`。

### WebSocket

- 唯一接口：`GET /ws`，Fastify WebSocket 插件注册，见 `apps/server/src/app.ts:4,66,163-169`。
- 连接后订阅仓储的全部事件；每次追加事件向所有 OPEN socket 广播完整事件 JSON。
- 没有 Workspace 过滤参数、认证、订阅确认、背压处理或服务端重放；客户端必须自行按 `workspaceId` 和 `sequence` 去重，并通过 REST events 补洞。
- 客户端选择 Workspace 并不改变 socket 订阅范围；其 URL 仍是 `/ws`，见 `apps/web/src/state/workspace.ts:15-17,133-137`。
- 当前没有 Task cancel、Workspace cancel/archive/delete、Session 恢复/重试等 REST 接口。

## 仓储与事件模型

### 存储与事件追加

`InMemoryWorkspaceRepository` 只有进程内 `Map<workspaceId, {view, events}>` 和监听器集合；无数据库、文件快照或启动恢复，见 `apps/server/src/repository.ts:60-62`。

`appendEvent` 的真实流程：

1. 以 `stored.events.length + 1` 生成单 Workspace 连续 sequence。
2. 生成 UUID 事件 ID，填 schemaVersion、workspaceId、当前 planVersionId、task/session/run 元数据、ISO timestamp，并深拷贝 payload。
3. push 到数组；立即用 `project(view, event)` 更新可变视图；向所有监听器广播深拷贝事件。

证据：`apps/server/src/repository.ts:99-129`。因此“不可变”仅适用于已保存事件对象的语义，代码没有 freeze，也没有阻止直接修改内部对象；`getView/getEvents` 通过 structuredClone 防止调用方直接改仓储。

### 视图投影

投影是手写 switch，而非通用 event reducer 注册表：

- workspace created/state changed：更新状态；reset/restart 清空 Goal、Plan、Task、依赖、Session、Artifact、Context、Decision、Issue、Branch、HumanInput 与预算计数。
- goal updated：替换当前 Goal。
- plan created/replanned：替换当前 Plan 和 `currentPlanVersionId`，更新所包含 Task 的 planVersionId，并按 ID 去重追加依赖。
- task created/state changed/health changed：增改 Task；状态变更增加 Task.version，并清空 currentSessionId；没有独立 `task.staled` 投影分支。
- session started/settled/failed：upsert Session，维护 Task.currentSessionId，并重新统计 starting/ready/running Session 数量。
- artifact created/versioned：把 Artifact 追加到数组并登记 producerTaskId；没有版本替换、消费者标记或过期处理。
- issue/branch/context/decision/human input：按事件更新对应数组；Context 按 id 替换当前 packet，旧版本仅在事件历史中。

证据：`apps/server/src/repository.ts:137-300`。

### 事件能力边界

事件 envelope 字段齐全，见 `packages/contracts/src/events.ts:34-46`；但 `runId` 没有实际赋值点，默认 null，见 `apps/server/src/repository.ts:12-17,112-115`。仓储追加和投影没有按 sessionId/runId/planVersion 拒绝迟到事件，也没有 payload Zod 校验；未知事件类型静默忽略，仍更新 updatedAt/lastEventSequence，见 `apps/server/src/repository.ts:296-300`。

事件目录声明了 `task.staled`、`artifact.versioned`、`decision.recorded`、`human_input.expired`、`budget.threshold_reached`，但 server 源码没有这些事件的 append 调用，见 `packages/contracts/src/events.ts:14-31` 与 `apps/server/src` 搜索结果。

### Context Packet 与 Plan Version

Context Packet 由 `createContextPacket` 生成：

- 引用 Goal、Workspace root、Task 当前 artifactIds 和 decisionRefs；
- constraints 来自 Goal，assumptions/snippets 为空；
- 先构造 contentHash 空串，再对 packet JSON 做 SHA-256；
- 每个 Task 获得 v1；人工回答后，对 blockingScope 内 Task 创建新 ID 的下一版本 packet，仅增加 decisionRef。

证据：`apps/server/src/runtime.ts:524-531,580-605`、`apps/server/src/ids.ts:7-8`。当前 Task 只保存最新 `contextPacketId`；旧版本没有作为可查询版本集合放入 WorkspaceView，只能从事件历史审计。真实 Child Prompt 只包含 Task 标题、目标、验收、输出契约和 root，不包含 packet ID、Artifact 引用或 Decision，见 `apps/server/src/stepcode-main-agent-runner.ts:279-290`。

Plan Version：初始 `createPlan` 生成新 ID，version=当前+1，先创建所有 Task 和 depends_on 依赖，再逐 Task 发 `task.created` 与 v1 Context。依赖方向为 `fromTaskId=前置任务`、`toTaskId=后置任务`，不校验重名 key、自依赖或环。证据：`apps/server/src/runtime.ts:244-314`。

动态 Branch 只发 `task.created`/`branch.created`，不创建新 Plan；只有人工回答路径的 `replanAfterHumanInput` 发 `plan.replanned`，把当前全部 Task 纳入新版本，并最多补一条 Branch→目标 Task 的依赖。其 `staleTaskIds` 只是 payload 数据，不会把 Task 标为 stale。证据：`apps/server/src/runtime.ts:412-470,539-577`。

## 状态转换

### 实际迁移表

Workspace（`apps/server/src/state-machine.ts:4-14`）：

- draft→planning/running/paused/canceled
- planning→running/paused/waiting_for_human/draft/canceled/failed
- running→paused/waiting_for_human/reviewing/completed/draft/failed/canceled
- paused→running/waiting_for_human/planning/draft/canceled
- waiting_for_human→running/paused/draft/failed/canceled
- reviewing→running/paused/completed/draft/failed/canceled
- completed/failed/canceled→draft，failed 另可→running

Task（`apps/server/src/state-machine.ts:16-25`）：

- planned→ready/running/waiting/canceled/failed
- ready→running/waiting/canceled/failed
- running→waiting/review/done/failed/canceled
- waiting→ready/running/failed/canceled
- review→done/running/canceled/failed
- done/failed/canceled 无出边

`assert*Transition` 只检查迁移表中是否允许，from===to 也直接通过；不校验等待原因、依赖、预算、并发或验收证据，见 `apps/server/src/state-machine.ts:27-38`。

### 请求如何改变对象

1. **Workspace**：create→workspace.created；goal→goal.updated；run→planning，再由 Runner→running；pause/resume/reset/answer 改变状态并追加事件。
2. **Task/Plan**：Runner 请求 Host.createPlan，Host 创建 PlanVersion、Task、依赖和 Context。Task 经 setTaskStatus 改变状态；Issue 分支和人工回答可增加 Task/Plan。
3. **Session**：`startSession` 创建并立即发 `session.started`；`progressSession` 追加进度；`settleSession` 追加 settled/failed。真实 Runner 仅为每个 Child 建 Host Session，没有持久化 Main Control Session。
4. **Artifact**：createArtifact 生成 ID、producerTaskId、hash，追加 artifact.created，投影把 ID 加到 Task.artifactIds。真实 Child 内容只保存 summary/size，正文被丢弃，URI 为 memory://。
5. **Issue/Branch**：Child 上报 Issue 后创建 open Issue，并询问 Main Agent 是否建 Branch/Human Input；Branch 对应一个 type=branch 的 Task，merged 只改状态和 artifactRefs。
6. **Human Input/Decision**：回答先发 human_input.answered（携带 Decision），再升级 Context、Plan，恢复 Workspace 和 Runner；投影同时把 Decision 放入 decisions。

证据：`apps/server/src/runtime.ts:92-241,330-410,412-537`、`apps/server/src/stepcode-main-agent-runner.ts:304-340,369-394`。

## 运行时编排

### 启动与真实 Runner

`createApp` 在进程内创建一个仓储和 Runtime，默认非 test 环境使用 `StepCodeMainAgentRunner`，通过 RPC Adapter 启动 `step` 子进程；模型、超时可环境变量配置，见 `apps/server/src/app.ts:68-88`。

真实 Runner 流程：

1. 请求 Main Agent 返回 JSON Plan（1–30 Task、依赖、风险、验收和输出契约），Zod 校验后交给 Host.createPlan。
2. `dispatchReadyTasks` 循环筛选 planned/ready 或可恢复 waiting 的 Task；仅依赖判断是必需 depends_on 的前置 Task 已 done。
3. 对 ready 列表逐个 `await executeTask`，不是并行调度。
4. 每个 Child：Task→running、Host Session→running、启动 StepCode Child、发送 Prompt、等 `agent_settled`、解析结果、登记 Artifact/Issue、settle Host Session，再 Task→failed/waiting/review/done。
5. 没有 ready Task 时，只有全部 Task done 且无 blocking open Issue 才完成 Workspace。

证据：`apps/server/src/stepcode-main-agent-runner.ts:86-155,224-350,396-403`。

### 模拟 Runner

`SimulatedAgentRunner` 根据 Goal 关键词选择数仓、分析或通用研发模板，同步调用 Host 完成大部分 Task；同样不是真正的并发执行。证据：`apps/server/src/simulated-agent-runner.ts:7-25,28-99,181-238,339-434,677-694`。

## 已实现能力

- **REST/WS 闭环**：Workspace、Goal、运行、暂停/恢复/重置、人工回答、事件查询和 WS 广播均有代码；API 测试覆盖主要生命周期，见 `apps/server/test/api.test.ts:31-121`。
- **单 Workspace 事件日志与投影**：sequence 连续，事件查询支持 after 游标，视图可由已保存事件的投影逻辑解释；测试断言 sequence 连续，见 `apps/server/test/runtime.test.ts:86-90`。
- **计划与任务图基础**：Agent JSON Plan 经 Zod 校验后建图；ScriptedAdapter 测试证明使用 Agent Plan 而非场景模板，见 `apps/server/test/stepcode-main-agent-runner.test.ts:108-131`。
- **依赖串行调度**：真实 Runner 有 ready 筛选和依赖完成判断，但属于串行执行。
- **Issue→Branch→Human Input→Plan v2 模拟闭环**：模拟测试验证 Plan version=2、Branch merged、Issue resolved、Task done 和 Artifact v2，见 `apps/server/test/runtime.test.ts:42-91,147-175`。
- **Context 基础版本化**：按 Task 生成 v1，人工回答生成新版本和 content hash。
- **基础错误映射与人工回答幂等**：重复回答返回 conflict，见 `apps/server/src/runtime.ts:199-240`、`apps/server/test/runtime.test.ts:108-115`。
- **本次验证**：`pnpm --filter @step-workspace/server test`：3 个测试文件、12 项测试全部通过；`pnpm --filter @step-workspace/server typecheck`：通过。

## 限制与风险

| 能力 | 真实实现程度 | 关键风险与证据 |
| --- | --- | --- |
| 持久化 | **未实现** | 仅 Map；重启丢失全部状态，见 `apps/server/src/repository.ts:60-62`。reset/restart 清空投影但保留事件数组，不是持久恢复 |
| 并行调度 | **未实现** | ready 列表逐个 await，见 `apps/server/src/stepcode-main-agent-runner.ts:245-249`；无 worker pool、冲突组、资源锁或加速比测试 |
| 并发限制 | **仅展示字段** | `maxConcurrency` 写入 Policy 和 budget；runningSessions 只在 Session 投影时重算，派发前不检查，见 `apps/server/src/repository.ts:49-55,223-236`、`apps/server/src/stepcode-main-agent-runner.ts:259-276` |
| 预算/用量 | **仅展示字段** | maxTasks 在 createPlan/createDynamicBranch 检查；maxTokens、usedTokens、usedCostMicros 没有派发预留、累计或结算，进度/结算 usage 不进入预算，见 `apps/server/src/runtime.ts:244-249,354-374`、`apps/server/src/stepcode-main-agent-runner.ts:304-340` |
| Stale 传播 | **未实现** | 没有 artifact.versioned 调用、版本约束比较、递归消费者标记或 task.staled 发射；`staleTaskIds` 仅写事件 payload，见 `apps/server/src/runtime.ts:569-577`、`apps/server/src/repository.ts:243-249` |
| 取消 | **未实现完整能力** | 没有 Task/Workspace cancel API；状态表允许 canceled，但没有 Runner 取消传播。pause 只改状态，不中断正在运行的 Child，见 `apps/server/src/runtime.ts:168-175`、`apps/server/src/state-machine.ts:4-25` |
| 暂停/恢复 | **部分实现且存在竞态** | pause 后真实 Runner 的 executeTask 仍会继续，finally 仍 close Child；resume 只重新调度，不恢复原进程/Session。重置调用异步 reset 却未 await，见 `apps/server/src/runtime.ts:178-197` |
| 进程重启恢复 | **未实现** | 无 Checkpoint、启动加载或 SessionRef 持久化；真实 Runner 的 mainSessions/activeChildren 都是内存 Map，见 `apps/server/src/stepcode-main-agent-runner.ts:78-79` |
| 迟到事件防护 | **未实现** | 仓储不校验 runId/sessionId/planVersion 与当前状态；runId 始终缺省 null，见 `apps/server/src/repository.ts:99-123` |
| Artifact 完整性 | **部分实现** | 新内容作为新 Artifact 追加，但没有不可变版本链、消费者约束、过期、归档或访问控制；真实 Runner 丢弃 Child 返回正文，只登记 memory URI 与 summary，见 `apps/server/src/stepcode-main-agent-runner.ts:304-315` |
| Context 传递 | **部分实现** | Host 有 Packet，但真实 Child Prompt 不传 packet/artifact/decision 引用，见 `apps/server/src/stepcode-main-agent-runner.ts:279-290` |
| 完成证据门禁 | **未实现** | Child 解析失败会降级为 completed，然后自动 review→done；completeIfFinished 只检查状态，不验证 artifact/acceptance，见 `apps/server/src/stepcode-main-agent-runner.ts:292-302,332-340,396-403` |
| Task 准入 | **弱实现** | 状态表允许 planned→running、waiting→running、running→done；不检查依赖环、Context、Blocking Issue、预算、并发或审批，见 `apps/server/src/state-machine.ts:16-38`、`apps/server/src/runtime.ts:244-302` |
| 动态任务 | **仅 Issue 分支路径** | 通用动态 Task 工具、重复检测、环检测、收益评估和越界人工确认缺失；createDynamicBranch 只检查 maxTasks，见 `apps/server/src/runtime.ts:412-470` |
| Human Input | **部分实现** | 已回答拒绝有效；dismiss/expire/timeout/defaultBehavior 无执行逻辑，deadlineAt 默认 null，见 `apps/server/src/runtime.ts:199-241,473-507` |
| 权限与安全 | **未实现生产边界** | CORS origin:true 全开放，REST/WS 无认证；allowedRoots/requireApprovalForHighRisk/allowExternalNetwork 只是 Policy 字段，未接入 StepCode permission，见 `apps/server/src/app.ts:63-66`、`packages/contracts/src/types.ts:36-43` |
| 事件模式校验 | **未实现** | envelope 是 TypeScript 类型，append 无 Zod/schema 校验；未知事件仍推进 sequence，见 `packages/contracts/src/events.ts:34-46`、`apps/server/src/repository.ts:296-300` |
| Session 记录真实性 | **简化** | startSession 固定 role=main、provider/model=simulated、stepSessionId/pid=null，即使真实 Runner 调用也如此；Main Control Session 不入 Host 视图，见 `apps/server/src/runtime.ts:330-350` |
| Workspace 错误语义 | **不一致** | detail/events 的未知 ID 在仓储抛普通 Error→500，而 runtime.getView 会先 assert→404；见 `apps/server/src/repository.ts:131-134`、`apps/server/src/runtime.ts:616-620`、`apps/server/src/app.ts:105-106` |

**总体结论**：当前后端是内存型垂直切片，具备可测试的 API/事件/投影骨架和模拟 Issue→Branch→Human Input→Plan v2 闭环；尚不具备生产级持久化、真正并行、预算/并发治理、Stale 传播、取消/恢复、迟到事件防护、完整权限链和证据门禁。不能将 12 项 server 测试通过等同于这些能力已实现。
