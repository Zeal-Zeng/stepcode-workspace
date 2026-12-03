# Step Workspace 端到端执行架构

> 核验日期：2026-12-01。范围：`apps/web`、`apps/server`、`packages/stepcode-adapter`、`packages/contracts` 以及 `test/smoke-simulated-2026-12-01`。本文描述当前源码的真实调用链，并把 PRD 目标与已实现能力分开；静态 Demo 不属于这条后端执行链。

## 真实模式时序

当前真实模式的主链为：

```text
React Web
  → Fastify REST
  → WorkspaceRuntime
  → InMemoryWorkspaceRepository（事实事件 + WorkspaceView 投影）
  → StepCodeMainAgentRunner
  → StepCodeAdapter.startSession()
  → step --mode rpc --include-live-events 子进程
  → StepCode Agent Loop / 模型 / 工具 / 权限
```

### 1. 用户提交 Goal 并启动运行

1. `GoalBrief` 提交由 `useWorkspace.submitGoal` 编排：先 `POST /api/workspaces/:id/goal`，再 `POST /api/workspaces/:id/run`，最后刷新 Workspace 快照。证据：`apps/web/src/state/workspace.ts:198-212`。
2. Fastify 的 Goal 路由用 Zod 校验后调用 `WorkspaceRuntime.setGoal`；Runtime 追加 `goal.updated`，Goal version 增加。证据：`apps/server/src/app.ts:122-126`、`apps/server/src/runtime.ts:110-134`。
3. `/run` 调用 `WorkspaceRuntime.run`：要求已有 Goal、同一 Workspace 只能有一个 active run；draft 先迁到 `planning`，随后 `await runner.run(workspaceId)`。证据：`apps/server/src/runtime.ts:136-166`。
4. 默认非 test 环境使用 `StepCodeMainAgentRunner`，Adapter 为 `createRpcStepCodeAdapter`，启动命令默认是 `step`，可通过 `STEPCODE_BINARY` 覆盖。证据：`apps/server/src/app.ts:68-88`。

> 当前 `/run` 会在 Runner 返回后才响应，因此真实执行期间该 HTTP 请求可能持续等待；实时上屏依赖 WebSocket，而不是 `/run` 的响应体。

### 2. Main Agent 生成 Plan v1

1. `StepCodeMainAgentRunner.run` 读取 Goal；没有 Plan 时调用 `askForPlan`。证据：`apps/server/src/stepcode-main-agent-runner.ts:86-113`。
2. `getMainSession` 通过 Adapter 启动 Main Session：`role=main`、`taskId=null`、cwd 为 Workspace root，并附加 `--plan-review-surface`。证据：`stepcode-main-agent-runner.ts:157-171`。
3. Adapter 构造参数 `step --mode rpc --include-live-events --cwd <root> ...`，以 stdin/stdout JSONL 与子进程通信。证据：`packages/stepcode-adapter/src/rpc.ts:56-61,324-348`。
4. Runner 发送 Main Prompt，要求只返回 JSON Plan；`runSession` 订阅 StepCode 事件，等待 `agent_settled`，再从事件中提取最后一条 Assistant 文本。证据：`stepcode-main-agent-runner.ts:138-155,173-212,416-435`。
5. Plan JSON 经 Zod 校验（1–30 个 Task、依赖、风险、验收、输出契约）后，Runner 调用 `host.createPlan`。证据：`stepcode-main-agent-runner.ts:13-25,99-112`。
6. `WorkspaceRuntime.createPlan` 创建 PlanVersion、Task、`depends_on` 依赖和每个 Task 的 Context Packet v1，并依次追加 `plan.created`、`task.created`、`context.created`。证据：`apps/server/src/runtime.ts:244-314,580-605`。
7. Runner 将 Workspace 置为 `running`，进入 ready-task 调度。证据：`stepcode-main-agent-runner.ts:110-112`。

### 3. Child Task 执行

1. `dispatchReadyTasks` 筛选 `planned/ready` 或可恢复 `waiting` 的 Task；必需 `depends_on` 的前置 Task 必须已 `done`。证据：`stepcode-main-agent-runner.ts:224-257`。
2. 对每个 ready Task，Runner 依次设置 `ready → running`，创建 Host Session 记录，再通过 Adapter 启动 Child Session。证据：`stepcode-main-agent-runner.ts:259-276`。
3. Child 启动参数包含 `--mode rpc --include-live-events --cwd <root>`，并注入 `STEPCODE_SUBAGENT_CHILD=1`、`STEP_DISABLE_WORKFLOW/CRON/GOAL=1`，禁止 Child 再递归编排。证据：`packages/stepcode-adapter/src/rpc.ts:324-338`。
4. Runner 发送 Child Prompt，要求返回 `{status, summary, artifacts, issues}` JSON。当前 Prompt 只包含 Task 标题、目标、验收、输出契约和 root，**没有显式传入 Context Packet ID、Artifact 引用或 Decision**。证据：`stepcode-main-agent-runner.ts:279-290`。
5. Adapter 将命令编码为 JSONL 写入子进程 stdin；子进程 stdout 被严格 UTF-8/JSONL 解码，`response` 用于确认命令，其他记录投影为 `StepCodeEvent`。证据：`packages/stepcode-adapter/src/jsonl.ts:8-68`、`rpc.ts:127-157,190-231`。
6. Runner 等待 `agent_settled` 或 `session_failed`；收到 settled 后提取 Assistant JSON。证据：`stepcode-main-agent-runner.ts:173-212`。
7. Child 结果先按 Zod 解析；解析失败会降级为 `completed`，把原始文本作为 Artifact。证据：`stepcode-main-agent-runner.ts:291-302`。
8. Artifact 通过 Host 登记为 `memory://` 引用，正文不落盘；随后 Issue 会触发 Main Agent 重规划，Host Session settled，Task 进入 `failed`、`waiting/conflict` 或 `review → done`。证据：`stepcode-main-agent-runner.ts:304-349`。
9. `finally` 关闭 Child Session；Adapter 先尽力发送 `abort`，再结束 stdin，必要时发送 SIGTERM/SIGKILL。证据：`stepcode-main-agent-runner.ts:346-349`、`packages/stepcode-adapter/src/rpc.ts:160-188,267-297`。

### 4. Issue、Branch、人工决策与重规划

1. Child 返回 blocking Issue 后，Runner 调用 `askForReplan`，复用 Main Session，要求 Main Agent 返回 `{branch, humanInput}`。证据：`stepcode-main-agent-runner.ts:318-330,369-394`。
2. 如果 Main Agent 给出 Branch，Host 追加 `task.created`、`branch.created`、`context.created`；Branch 是一个 `type=branch` 的 Task，并建立 `branched_from` 关系。证据：`apps/server/src/runtime.ts:412-470`。
3. 如果给出 Human Input，Host 追加 `human_input.requested`，Workspace 进入 `waiting_for_human`，阻塞范围内 running Task 改为 `waiting/human_input`。证据：`runtime.ts:473-507`。
4. WebSocket 把事件推到前端；`App` 从 `view.humanInputs` 找到 pending 请求并自动打开 `HumanInputModal`。证据：`apps/web/src/app/App.tsx:40-41,109`。
5. 用户回答调用 `POST /api/workspaces/:id/human-inputs/:requestId/answer`。Runtime 校验 pending 与 option 归属，生成 Decision，追加 `human_input.answered`（投影同时写 Decision）。证据：`apps/server/src/app.ts:148-152`、`runtime.ts:199-241`、`repository.ts:285-290`。
6. Runtime 升级阻塞范围 Task 的 Context Packet，调用 `replanAfterHumanInput` 生成 Plan v+1，并把 Branch 到目标 Task 的依赖纳入新版本；随后解决关联 Issue、Workspace 回到 `running`，调用 `runner.resumeAfterHumanInput`。证据：`runtime.ts:235-241,524-577`。
7. 真实 Runner 的恢复实现是重新扫描 ready/waiting Task；它**不会自动合并 Branch，也不会因为 Artifact 新版本自动重跑已经 done 的 Task**。当前真实路径只有调度恢复，没有完整的 Stale 传播和分支合并治理。证据：`stepcode-main-agent-runner.ts:115-124,224-257`；`mergeBranch` 在真实 Runner 中没有调用点。

### 5. 完成

`completeIfFinished` 仅在全部 Task 为 `done`、无 pending Human Input、无 open blocking Issue 时调用 `completeWorkspace`，追加 `workspace.state_changed` 与 `workspace.completed`。证据：`stepcode-main-agent-runner.ts:396-403`、`apps/server/src/runtime.ts:534-537`。

当前完成门禁只检查状态，不验证 Artifact 内容、验收证据或未处理队列；Child JSON 解析失败还会降级为 completed，因此不能把 `workspace.completed` 视为生产级验收证据。

## 模拟模式时序

模拟模式保留同一套 Web、Fastify、Runtime、Repository、REST/WS 和投影链，只把 `AgentRunner` 替换为 `SimulatedAgentRunner`：

```text
React Web → Fastify → WorkspaceRuntime → Repository
                                  → SimulatedAgentRunner（无 Adapter、无 StepCode 子进程）
```

1. `WORKSPACE_AGENT_MODE=simulated` 或 `NODE_ENV=test` 时选择模拟 Runner。证据：`apps/server/src/app.ts:75-88`。
2. Runner 根据 Goal 关键词选择 warehouse / analysis / generic 模板，直接调用 `host.createPlan`，不是模型自主拆解。证据：`apps/server/src/simulated-agent-runner.ts:7-25`。
3. 模板按固定顺序同步调用 `executeTask`：状态迁移、Host Session、模拟 progress、Artifact、`review → done` 都在进程内完成，没有模型、工具、凭据或外部网络。证据：`simulated-agent-runner.ts:677-701`。
4. 数仓模板在 DWD 阶段生成重复主键 Issue、Fix Branch 和 Human Input；Workspace 停在 `waiting_for_human`。证据：`simulated-agent-runner.ts:589-633`。
5. 用户回答仍走真实 REST/Runtime：Decision → Context 升级 → Plan v2 → Issue resolved → `resumeAfterHumanInput`。证据：`apps/server/src/runtime.ts:199-241,539-577`。
6. 模拟恢复路径会执行 Branch Task、调用 `mergeBranch`、按 Decision 重跑 DWD 为 v2，再完成质量与汇总任务。证据：`simulated-agent-runner.ts:131-179`。

### 冒烟结果

`test/smoke-simulated-2026-12-01/report.md` 与 `browser-evidence.json` 记录了一次完整浏览器冒烟：

- Workspace 创建、Goal 提交、Plan v1、6 个 Task、Issue、Fix Branch、`waiting_for_human` 均通过。
- 节点选择、暂停/继续、人工回答、Decision、Plan v1→v2、Branch merged、Issue resolved、6/6 Task done、8 个 Artifact、Workspace completed、Reset 均通过。
- 事件流共 91 个事件；浏览器控制台错误、网络错误、HTTP 4xx/5xx、后端服务错误均为 0。
- 唯一显示缺陷：暂停、继续及完成后的部分截图中 React Flow 主画布空白，迷你地图仍有节点；API 状态、指标与 Inspector 正确，核心业务断言未受影响。

该冒烟证明的是**模拟模式 + 真实 Web/Fastify/Runtime/Repository/WS** 的闭环，不证明真实 StepCode 或真实模型执行已经通过。

## 事件与状态一致性

### Repository 到 WebSocket

`InMemoryWorkspaceRepository.appendEvent` 的真实顺序是：

1. 以当前 Workspace 事件数组长度 +1 生成连续 `sequence`。
2. 构造 envelope：`id/type/schemaVersion/workspaceId/planVersionId/taskId/sessionId/runId/sequence/timestamp/payload`。
3. 先 push 事件，再调用 `project(view, event)` 更新当前 WorkspaceView，最后向所有监听器广播深拷贝事件。证据：`apps/server/src/repository.ts:99-129`。
4. Fastify `/ws` 连接订阅 Repository，每次事件向所有 OPEN socket 发送完整 JSON。证据：`apps/server/src/app.ts:163-169`。

因此领域状态变更与事件广播共享同一个进程内串行入口；前端不应根据 Assistant 文本推断状态，而应消费 Repository 投影出的事实。

### WebSocket 到前端状态投影

1. 前端选中 Workspace 后先 `GET /api/workspaces/:id` 获取 `WorkspaceView`，再 `GET /events?after=0` 获取历史。证据：`apps/web/src/state/workspace.ts:91-116`。
2. WebSocket URL 固定为 `/ws`，不按 Workspace 过滤；客户端收到事件后先比较 `workspaceId`，忽略其他 Workspace。证据：`workspace.ts:15-17,133-151`。
3. `mergeEvents` 按事件 ID 去重、按 sequence 排序；普通模式丢弃旧 sequence，过滤与当前 Plan 不一致的事件，补洞时允许插入较早事件。证据：`apps/web/src/state/events.ts:14-33`。
4. 收到 `sequence > current + 1` 时立即请求历史补洞；WebSocket 连接建立时也总是从当前游标补洞。证据：`workspace.ts:123-142`。
5. 每个有效 WS 事件还会触发一次 quiet `GET /api/workspaces/:id`，让画布、Inspector、Session 面板最终与 Repository 的 WorkspaceView 对齐。证据：`workspace.ts:143-152`。
6. 断线按 1、2、4、8 秒指数退避，上限 15 秒；切换 Workspace 时关闭旧 socket 并防旧连接回写。证据：`workspace.ts:156-169`。

### 一致性边界

- Repository 仅内存存储，重启丢失全部 Workspace 与事件；没有 Snapshot 恢复或 Checkpoint。证据：`repository.ts:60-62`。
- `runId` 当前没有实际赋值点，默认 null；后端没有按 `runId/sessionId/planVersion` 拒绝迟到事件。证据：`repository.ts:112-116`。
- `appendEvent` 不做 payload schema 校验，未知事件类型仍推进 sequence，只是不修改投影。证据：`repository.ts:296-300`。
- `task.staled`、`artifact.versioned` 等类型存在，但真实执行链没有完整发射与传播；`staleTaskIds` 目前只是 Plan replan payload。证据：`packages/contracts/src/events.ts`、`apps/server/src/runtime.ts:569-577`。
- WS 无认证、Workspace 订阅参数、ACK、背压或服务端重放；一致性依赖客户端去重和 REST 补洞。
- 重连成功只补事件，不主动刷新快照；若断线期间没有新事件到达，UI 快照可能暂时陈旧。证据：`apps/web/src/state/workspace.ts:123-169`。

## 关键路径

| 阶段 | Web | Fastify | Runtime / Repository | Runner / Adapter / StepCode |
| --- | --- | --- | --- | --- |
| 启动 | `submitGoal` | `/goal` → `/run` | `setGoal` → `run` → `planning` | `StepCodeMainAgentRunner.run` |
| 规划 | 等待 WS/快照 | 无独立规划 API | `createPlan` 写 Plan/Task/Context 事件 | Main Session → `step --mode rpc` → JSON Plan |
| 派发 | 画布显示 Task | 无独立派发 API | Task `ready/running` + Host Session | `dispatchReadyTasks` → Adapter Child Session |
| 执行 | Session/Inspector 更新 | 无独立执行 API | progress/artifact 事件 | Child Prompt → StepCode 工具执行 → `agent_settled` → JSON Result |
| 异常 | Issue/Branch/人工弹窗 | `/answer` | Issue、Branch、HumanInput、Decision、Plan v2 | Main Session replan；Child/Ready Task 恢复 |
| 完成 | Workspace completed | `/run` 最终返回或 Reset | `completeWorkspace` 事件 | `completeIfFinished` 状态检查 |
| 上屏 | REST View + Event 列表 | `/ws` + `/events` | `appendEvent` 投影并广播 | StepCode 事件由 Runner 消费，不直接直达 Web |

关键代码入口：

- Web 状态编排：`apps/web/src/state/workspace.ts`
- REST/WS 注册：`apps/server/src/app.ts`
- 生命周期与 Host 能力：`apps/server/src/runtime.ts`
- 事件与投影：`apps/server/src/repository.ts`
- 真实编排：`apps/server/src/stepcode-main-agent-runner.ts`
- RPC JSONL Adapter：`packages/stepcode-adapter/src/rpc.ts`
- 严格 JSONL：`packages/stepcode-adapter/src/jsonl.ts`
- 模拟编排：`apps/server/src/simulated-agent-runner.ts`
- 冒烟证据：`test/smoke-simulated-2026-12-01/report.md`

## 并行与阻塞行为

### 当前不是真正并行

- 真实 Runner 虽然先计算 ready 列表，但执行方式是 `for (const task of ready) { await executeTask(...) }`，同一 Workspace 内 Task 串行。证据：`apps/server/src/stepcode-main-agent-runner.ts:245-249`。
- 模拟 Runner 的 `executeTask` 是同步函数，任务按模板顺序完成，也不是并发。证据：`apps/server/src/simulated-agent-runner.ts:677-694`。
- Policy 的 `maxConcurrency` 只写入 Workspace 和 budget 投影，派发前没有并发准入检查；没有 worker pool、冲突组、资源锁或加速比测试。证据：`repository.ts:26-33,49-55,223-236`、`stepcode-main-agent-runner.ts:224-249`。

### 已实现的阻塞

- **依赖阻塞**：只有 `required && kind !== branched_from` 的依赖要求前置 Task `done`；不检查 Artifact 版本、`consumes` 约束或 Blocking Issue。证据：`stepcode-main-agent-runner.ts:253-257`。
- **人工输入阻塞**：存在 pending Human Input 时调度循环直接返回；新的人工请求会把 Workspace 置为 `waiting_for_human`。证据：`stepcode-main-agent-runner.ts:227-230`、`runtime.ts:496-506`。
- **暂停阻塞**：Workspace paused 时调度循环返回；但 pause 不关闭正在运行的 StepCode Child，只把 running Task 改成 waiting/approval。证据：`stepcode-main-agent-runner.ts:227-229`、`runtime.ts:168-175`。
- **运行互斥**：同一 Workspace 的 `activeRuns` 阻止第二个 run，也阻止 active run 期间 reset。证据：`runtime.ts:85,136-166,192-196`。
- **Issue 阻塞完成**：open blocking Issue 会阻止 `completeIfFinished`。证据：`stepcode-main-agent-runner.ts:396-403`。

### 真实模式与模拟模式的核心差异

| 维度 | 真实模式 | 模拟模式 |
| --- | --- | --- |
| 规划 | Main Agent 通过 StepCode 生成 JSON Plan | 关键词选择固定模板 |
| 执行 | Adapter 启动 `step` 子进程，模型/工具/权限由 StepCode 负责 | 进程内同步生成 Session/Artifact |
| 结果 | Child JSON 经 Zod；解析失败降级 completed | 固定 Artifact 与状态迁移 |
| Context | Host 有 Packet，但真实 Child Prompt 未显式传递引用 | 模板直接执行，无模型上下文问题 |
| Artifact | `memory://` 元数据，正文未落盘 | `memory://` 模拟元数据 |
| Branch 收尾 | 真实 Runner 未自动 merge，未实现完整 Stale 重跑 | 冒烟路径执行 merge、Issue resolve、DWD v2 |
| 并行 | 未实现，ready Task 逐个 await | 未实现，同步串行 |
| 已验证范围 | Adapter 单测与 ScriptedAdapter 单测；未做真实 StepCode Web E2E | 完整浏览器冒烟通过，但有 React Flow 画布空白缺陷 |

**结论**：当前已打通“Web 意图 → Fastify → Runtime/Repository → Runner →（真实 Adapter/StepCode 或模拟 Runner）→ 事件 → WebSocket → 前端投影”的垂直切片。真实 StepCode 路径具备 RPC 子进程调用骨架，模拟路径具备完整业务冒烟证据；但两种模式当前都不是并行调度，真实模式也尚未完成持久化、完整 Context 传递、Stale 传播、Branch 合并、取消/恢复和完成证据门禁。
