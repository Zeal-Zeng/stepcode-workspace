# Step Workspace PRD 实现差距与风险分析

- 对照基线：`docs/PRD.md` Draft v0.1（2026-11-30）。
- 分析范围：`apps/server`、`apps/web`、`packages/contracts`、`packages/stepcode-adapter`、现有测试与部署文件。
- 证据约定：路径均相对于 Workspace 根目录；`文件:行号` 为静态证据，测试/探针结果为运行证据。
- 结论：当前是可运行的单进程原型，不是 PRD 意义上的可恢复、可审计、受预算与权限约束的 MVP。FR-001～FR-023 中，4 项已实现、19 项部分实现；持久化、真实并行、预算执行、Workspace 策略强制和证据验收是主要阻塞项。

## 能力矩阵

### P0 功能需求

| ID | 需求 | 状态 | 实现与差距 | 证据 |
| --- | --- | --- | --- | --- |
| FR-001 | Workspace 管理 | 部分实现 | 已支持创建、列表、查看、暂停、恢复、重置；缺少归档、删除及删除影响确认。重置会清空派生状态，不等于归档/删除。 | `apps/server/src/app.ts:109-160`；`apps/server/src/runtime.ts:168-197`；`apps/server/test/api.test.ts:31-68` |
| FR-002 | Goal Brief | 部分实现 | API 支持目标、成功标准、非目标、约束、验收；预算和自治级别仅在创建 Workspace 时配置，Goal Brief 无对应字段。Web 表单还遗漏非目标，且把成功标准同时写入验收。 | `packages/contracts/src/api.ts:10-16`；`apps/web/src/features/goal/GoalBrief.tsx:29-38`；`apps/server/src/app.ts:25-38` |
| FR-003 | Main Agent 会话 | 部分实现 | 每个 Workspace 在进程内通过 `mainSessions` 复用 Main Session；但 SessionRef 未持久化，重启后丢失，不能恢复控制会话。 | `apps/server/src/stepcode-main-agent-runner.ts:78-99,157-170`；`apps/server/src/repository.ts:60-62` |
| FR-004 | 自动复杂度评估 | 部分实现 | Main Agent 会生成拆解理由，但计划 schema 只有 `reason/tasks`，没有复杂度、执行策略或评估维度输出；提示词也未要求返回这些字段。 | `apps/server/src/stepcode-main-agent-runner.ts:13-25,138-155`；PRD `docs/PRD.md:222-255` |
| FR-005 | 自动任务拆解 | 已实现 | Main Agent 根据 Goal 返回任务图，Host 创建 Task Node 和 Plan v1；有非模板回归测试。 | `apps/server/src/stepcode-main-agent-runner.ts:99-112`；`apps/server/src/runtime.ts:244-314`；`apps/server/test/stepcode-main-agent-runner.test.ts:108-131` |
| FR-006 | 依赖推断 | 部分实现 | 支持 `depends_on` 和动态支线的 `branched_from`；类型层定义了 `consumes/blocks/contains`，但计划创建只生成 `depends_on`，Issue 不会生成 `blocks` 边，也没有产物版本契约。 | `packages/contracts/src/types.ts:29,103-112`；`apps/server/src/runtime.ts:286-301,453-467` |
| FR-007 | 子会话派发 | 已实现 | RPC Adapter 可启动子进程、发送 prompt、订阅事件、关闭/abort；Runner 可派发并回收子任务。监控粒度较粗，但核心生命周期已打通。 | `packages/stepcode-adapter/src/rpc.ts:56-61,127-188,324-349`；`apps/server/src/stepcode-main-agent-runner.ts:259-349`；`packages/stepcode-adapter/src/rpc.test.ts:75-205` |
| FR-008 | 并行调度 | 部分实现 | 有 Ready 过滤和依赖等待，但 `executeTask` 被逐个 `await`，实际子任务串行；`maxConcurrency` 只展示不执行，预算和写冲突也未参与调度。 | `apps/server/src/stepcode-main-agent-runner.ts:224-257`；`apps/server/src/repository.ts:49-55`；运行探针：2 个独立 Task、配置并发 2，实测子会话最大并发为 1 |
| FR-009 | Context Packet | 部分实现 | 会创建、版本化并计算 hash，人工回答后会追加 Decision 引用；但派发子会话的 prompt 未包含 Context Packet、Goal 约束、产物引用或 Decision，实际没有完成上下文传递。 | `apps/server/src/runtime.ts:524-531,580-605`；`apps/server/src/stepcode-main-agent-runner.ts:279-290` |
| FR-010 | Artifact 管理 | 部分实现 | 登记元数据、版本、hash、敏感级别并展示；真实 Runner 使用 `memory://` URI，未保存产物内容，也没有下载、访问控制、版本对比或过期管理。 | `packages/contracts/src/types.ts:133-147`；`apps/server/src/stepcode-main-agent-runner.ts:304-315`；`apps/web/src/features/inspector/Inspector.tsx:66` |
| FR-011 | Task Result | 部分实现 | 接收 summary、artifacts、issues；但 schema 仅允许 `completed/blocked/failed`，缺少 `completed_with_issues/canceled`，也没有 evidence、usage、assumptions、decisions、requests。JSON 解析失败还会降级为 completed。 | `apps/server/src/stepcode-main-agent-runner.ts:27-42,291-340`；PRD `docs/PRD.md:473-490` |
| FR-012 | Issue/Branch | 已实现 | 子任务 Issue 会触发 Main Agent 重规划，并可创建动态 Branch；人工回答后支线执行并合并。已有模拟闭环测试。 | `apps/server/src/stepcode-main-agent-runner.ts:318-330,369-394`；`apps/server/src/runtime.ts:412-470,517-522`；`apps/server/test/runtime.test.ts:43-91` |
| FR-013 | 动态重规划 | 部分实现 | 人工回答会生成 Plan v2 和 `staleTaskIds` 载荷；但没有 `task.staled` 事件、递归消费者标记、产物版本变化触发或通用重跑机制。 | `apps/server/src/runtime.ts:539-578`；`packages/contracts/src/events.ts:5-32`；PRD `docs/PRD.md:630-637` |
| FR-014 | Human Input Request | 已实现 | 支持结构化请求、回答校验、Decision 记录、Context Packet 更新、Plan 重规划和任务恢复；重复回答会被拒绝。 | `apps/server/src/runtime.ts:199-242,473-508`；`apps/server/test/runtime.test.ts:72-91,108-115`；`apps/server/test/api.test.ts:42-62` |
| FR-015 | 实时事件 | 部分实现 | REST/WebSocket 可推送领域事件，前端支持重连、按 sequence 补洞和幂等合并；但服务端不持久化、不按 Workspace 授权广播，且真实工具调用事件未转成 Workspace 事件。 | `apps/server/src/app.ts:154-169`；`apps/web/src/state/workspace.ts:118-170`；`apps/web/src/state/events.ts:14-32`；`apps/server/src/stepcode-main-agent-runner.ts:173-211` |
| FR-016 | 画布视图 | 部分实现 | 可展示 Task/Branch 和依赖；Issue 只存在独立集合，未创建 Task Node，因此画布不显示 Issue 节点。没有关键路径计算或高亮。 | `apps/web/src/features/canvas/TaskCanvas.tsx:22-48`；`apps/web/src/features/canvas/model.ts:27-75`；`apps/server/src/runtime.ts:390-409` |
| FR-017 | Inspector | 部分实现 | 展示概览、Context、Session、Artifact、Issue、事件；缺少上下游依赖、实时 Session 输出、工具调用、Main Agent 规划理由和完整人工请求详情。 | `apps/web/src/features/inspector/Inspector.tsx:20-68` |
| FR-018 | 会话管理 | 部分实现 | 可查看 Session 列表和 Workspace 级恢复；没有 Session 切换、读取历史、单独 retry/cancel/close 的 API，真实 Runner 也未持久化 StepSessionId/PID。 | `apps/web/src/features/session/SessionPanel.tsx:16-39`；`apps/server/src/app.ts:109-160`；`packages/stepcode-adapter/src/types.ts:26-37` |
| FR-019 | 暂停与取消 | 部分实现 | Workspace 暂停/恢复已实现；暂停只把 Running 改为 Waiting，不停止已启动的 StepCode 子进程。Task 级暂停、Workspace/Task 取消均未实现。 | `apps/server/src/runtime.ts:168-190`；`apps/server/src/state-machine.ts:4-25`；`apps/server/src/app.ts:128-160` |
| FR-020 | 审计日志 | 部分实现 | 事件追加式记录计划、任务、Decision 等，但全部在内存中，重启丢失；没有权限检查、高风险审批、删除/归档等完整审计，也没有持久化重放。 | `apps/server/src/repository.ts:60-62,94-129`；`apps/server/test/api.test.ts:94-120` |
| FR-021 | StepCode 适配器 | 部分实现 | RPC JSONL、进程启动、超时、abort、协议错误处理较完整；但公开接口缺少 PRD 的 `steer/followUp/getState/getMessages/getEntries/closeSession` 等统一方法，且无 SDK stdio 模式。 | `packages/stepcode-adapter/src/types.ts:26-37`；`packages/stepcode-adapter/src/rpc.ts:72-403`；PRD `docs/PRD.md:1141-1158` |
| FR-022 | 基础权限 | 部分实现 | 真实 StepCode 子进程可沿用其工具权限；但 Workspace Policy 仅存储，`allowedRoots`、`requireApprovalForHighRisk`、`allowExternalNetwork` 未执行。API/WebSocket 无认证或角色校验，CORS 允许所有来源。 | `apps/server/src/repository.ts:26-33,64-73`；`apps/server/src/app.ts:63-66`；`apps/server/src/stepcode-main-agent-runner.ts:269-275`；PRD `docs/PRD.md:1184-1214` |
| FR-023 | 动态新建子任务 | 部分实现 | Issue 后可创建 Branch Task，并补充 Brief、Context、验收和 Plan Version；但仅在 Issue 报告路径触发，不是持续评估，也没有通用 `create_task`、越界预算/范围/风险确认逻辑。 | `apps/server/src/stepcode-main-agent-runner.ts:318-330,369-394`；`apps/server/src/runtime.ts:412-470,539-578`；PRD `docs/PRD.md:275-315` |

### 非功能要求

| 领域 | 状态 | 差距与证据 |
| --- | --- | --- |
| 持久化 | 未实现 | Repository 是 `Map` 内存存储；Workspace、Event、SessionRef、Artifact 均无 SQLite/PostgreSQL。新建 Repository 后原 Workspace 丢失，运行探针 `restartLost=true`。证据：`apps/server/src/repository.ts:60-62`；`README.md:128-132`。 |
| 恢复 | 部分实现 | 支持进程内 pause/resume、reset、人工输入后恢复；无 Checkpoint、重启恢复、崩溃 Session 标记或孤儿进程清理。证据：`apps/server/src/runtime.ts:168-190`；`apps/server/src/index.ts:14-18`；PRD `docs/PRD.md:813-819`。 |
| 预算 | 部分实现 | `maxTasks` 会校验，`maxTokens/usedTokens/usedCostMicros` 只初始化和展示；真实/模拟用量均未累计，超预算不会阻止派发。证据：`apps/server/src/runtime.ts:244-249`；`apps/server/src/runtime.ts:354-374`；探针配置 `maxTokens=1`，运行后 `usedTokens=0`。 |
| 并发 | 部分实现 | 依赖调度存在，但真实 Runner 串行执行；`maxConcurrency` 未作为 admission control，也无 worktree、文件锁或冲突检测。证据：`apps/server/src/stepcode-main-agent-runner.ts:245-249`；探针实测最大子会话并发 1。 |
| 权限 | 部分实现 | 依赖 StepCode 自身权限，但 Workspace 双层策略未落地；无 API 认证、Workspace 成员角色或 WebSocket 授权。证据：`apps/server/src/app.ts:63-66,163-169`；`apps/server/src/repository.ts:36-43`。 |
| 审计 | 部分实现 | 有内存追加事件和 sequence；无持久化、权限事件、完整性保护、保留策略或恢复重放。证据：`apps/server/src/repository.ts:94-129`。 |
| 测试 | 部分实现 | `pnpm check` 通过：类型检查、37 个测试、构建均成功；但无真实 StepCode RPC 端到端、重启恢复、并行/预算、权限绕过、删除/取消、浏览器 E2E 或性能测试。证据：本次运行结果；`apps/server/test/*`、`apps/web/src/**/*.test.*`、`packages/stepcode-adapter/src/*.test.ts`。 |
| 部署 | 部分实现 | 有单机 Node 启动脚本和 Web 构建；无 Dockerfile/Compose、CI、数据库迁移、对象存储、Worker Pool、TLS/反向代理配置。证据：`apps/server/package.json:6-12`；`apps/server/src/index.ts:1-18`；部署文件搜索无匹配；`docs/DEPLOYMENT.md` 仍为 Draft 设计。 |
| 可靠性 | 部分实现 | RPC 协议错误、超时、abort、SIGKILL 升级有测试；但事件至少一次投递、崩溃恢复和持久化事实不成立。证据：`packages/stepcode-adapter/src/rpc.test.ts:156-205`；`apps/server/src/repository.ts:60-62`。 |
| 性能 | 无法确认 | 无 50 Task/100 Session、首屏 <2s、事件 <500ms、虚拟列表等基准；Web 主 chunk 501.54 kB，存在 >500 kB 警告。证据：本次 `pnpm check` 构建输出。 |
| 安全与隐私 | 部分实现 | Provider Key 由 StepCode 持有是正确边界；但 Artifact 无 ACL/脱敏执行，日志可能记录错误文本，CORS 全开，Workspace 间事件全广播。证据：`apps/server/src/app.ts:65,163-169,105-106`；`packages/contracts/src/types.ts:133-147`。 |
| 可观测性 | 部分实现 | 有 Workspace 事件时间线和 Session 摘要；缺少模型用量、延迟、失败原因、Tool Call/Artifact 的完整关联，也缺少指标和 trace。证据：`apps/web/src/features/inspector/Inspector.tsx:65-68`；`apps/server/src/stepcode-main-agent-runner.ts:173-211`。 |
| 可维护性 | 部分实现 | contracts 与 adapter 已分离，未依赖 StepCode 内部 dist；但 adapter 契约不完整、协议仅 schemaVersion 1，且无替换引擎或数据库的实现验证。证据：`packages/stepcode-adapter/src/types.ts`；`packages/contracts/src/events.ts:3`。 |

## 关键差距

1. **状态与事实不能跨重启保存。** 内存 Repository 使 Workspace、Event、Artifact 和 SessionRef 在进程退出后全部丢失，直接违反 PRD 的持久化、恢复和审计要求。
2. **Workspace Policy 没有形成执行边界。** 配置字段存在，但并发、Token、路径、网络和高风险审批均未进入派发决策；API 与 WebSocket 也没有身份和 Workspace 授权。
3. **“并行调度”实际是串行。** Ready 任务被逐个 `await`，探针在配置 `maxConcurrency=2` 时仍只观察到 1 个并发子会话；同时没有写冲突隔离。
4. **Context Packet 与 Artifact 没有进入子任务执行链路。** 子任务 prompt 只包含标题、目标、验收、输出契约和 rootPath；上游产物、Decision、约束均未显式传递，兄弟任务无法按 PRD 通过版本化产物协作。
5. **完成判定缺少证据门禁。** 真实 Runner 在解析失败时把原始文本当作 completed，并在无阻塞 Issue 时直接 `review → done`；未执行 outputContract、acceptanceCriteria 或产物验证。模拟 Runner 也直接写入“验收通过”。
6. **Stale 传播与通用重规划不完整。** 当前只有人工回答后的 Plan v2 和 `staleTaskIds` 字段；没有 `task.staled`、递归消费者失效、产物版本变化触发或补偿任务。
7. **暂停不等于停止执行，取消能力缺失。** Workspace 暂停只改状态，已启动的 StepCode 子进程继续运行；Task 暂停、Session 取消、Workspace 取消均无 API。
8. **真实集成证据不足。** 唯一 Main Agent 回归测试使用 ScriptedAdapter；RPC 测试使用 FakeChild。没有真实 `step` 二进制的 CI/E2E 证据，无法确认协议、权限和模型行为在生产环境稳定。
9. **运行接口不适合长任务。** `POST /api/workspaces/:id/run` 同步等待整个 Main Agent/子任务流程，单次运行可等待最多 600 秒，容易受代理超时影响，也无法可靠观察中间进度。
10. **画布与 PRD 的核心可观察对象不一致。** Issue 没有进入 TaskNode 图，关键路径未计算；Inspector 的依赖、实时输出和规划理由也不完整。

## 风险清单

按“影响 × 发生概率”排序；修复成本为相对估计：S/M/L。

| 排名 | 风险 | 影响 | 概率 | 修复成本 | 证据与后果 |
| --- | --- | --- | --- | --- | --- |
| R1 | 重启丢失全部 Workspace 状态 | 严重 | 高 | M | `repository.ts:60-62`；用户刷新进程/部署后目标、任务、审计和产物索引消失。 |
| R2 | Workspace 权限与高风险审批被绕过 | 严重 | 高 | M | `app.ts:63-66,163-169`；`repository.ts:36-43`；策略字段未执行，API 无认证，CORS 全开。 |
| R3 | 无证据的自动完成 | 严重 | 高 | M | `stepcode-main-agent-runner.ts:291-340`；解析失败也 completed，验收标准未验证，可能交付错误结果。 |
| R4 | 上下文/产物未传递导致任务基于不完整信息执行 | 高 | 高 | M | `stepcode-main-agent-runner.ts:279-290`；依赖任务拿不到上游版本化产物和 Decision。 |
| R5 | 并行承诺未实现且预算不生效 | 高 | 高 | M | `stepcode-main-agent-runner.ts:245-249`；`runtime.ts:354-374`；性能目标和成本边界均失守。 |
| R6 | 产物内容只存在于 `memory://` 引用 | 高 | 高 | M | `stepcode-main-agent-runner.ts:304-315`；UI 可展示元数据但无法取回真实代码/报告内容。 |
| R7 | 暂停/取消语义与真实进程不一致 | 高 | 中 | M | `runtime.ts:168-190`；用户以为已暂停，模型和工具仍可能继续产生副作用。 |
| R8 | Stale 与重跑范围不可信 | 高 | 中 | M | `runtime.ts:539-578`；仅记录 staleTaskIds，没有实际失效事件和递归传播。 |
| R9 | 真实 StepCode 协议/权限未验证 | 高 | 中 | M | `stepcode-main-agent-runner.test.ts:49-106` 使用 ScriptedAdapter；`rpc.test.ts` 使用 FakeChild。 |
| R10 | 长任务同步 HTTP 请求超时 | 中高 | 中 | M | `app.ts:128-131`；`runtime.ts:136-166`；`runTimeoutMs=600_000`。 |
| R11 | 审计与 WebSocket 跨 Workspace 泄露 | 中高 | 中 | M | `app.ts:163-169`；所有连接收到所有 Workspace 事件，仅前端过滤。 |
| R12 | 循环依赖/异常计划使 Workspace 卡在 Running | 中 | 中 | S | 提示词要求 DAG（`stepcode-main-agent-runner.ts:146`），但 Host 未做环检测；`completeIfFinished` 只处理全部 done。 |
| R13 | UI 状态投影不完整 | 中 | 高 | S | `model.ts:27-75` 只渲染 tasks/dependencies；Issue 集合无法成为画布节点，关键路径缺失。 |
| R14 | 删除/归档语义缺失 | 中 | 高 | S | `app.ts:109-160` 无对应路由；无法满足隐私删除和 Workspace 生命周期管理。 |

## 优先级建议

### P0：先修复正确性、安全性和可恢复性

1. **持久化与恢复**：引入 SQLite（MVP）/PostgreSQL（生产），持久化 Workspace、Plan、Task、Dependency、SessionRef、Artifact 元数据、Decision、HumanInput 和 Event；重启后重建快照、Ready 队列和失效 Session。
2. **策略执行与认证**：在 API/WebSocket 加入本地 token 或登录态；所有请求校验 Workspace 权限；在派发前强制 `allowedRoots`、`maxConcurrency`、`maxTokens`、网络和高风险审批。
3. **真实调度器**：把逐个 `await` 改为有界并发调度，加入预算账本、重试上限、写冲突检测和 worktree/串行策略；补充并发、预算耗尽和冲突测试。
4. **上下文与产物闭环**：把 Context Packet、Goal 约束、Decision、版本化 Artifact 引用注入子任务 prompt；保存真实产物内容并按 hash/version 存取。
5. **证据门禁**：完成前验证 outputContract、acceptanceCriteria、产物存在性和测试证据；禁止 JSON 解析失败时默认 completed。
6. **Stale 与重跑**：实现 `artifact.versioned → task.staled` 递归传播、重跑范围和 Plan Version 更新，并保证事件可重放。
7. **进程控制**：暂停时 abort/挂起子进程；补齐 Task/Workspace/Session 取消、重试和状态一致性测试。

### P1：补齐 MVP 产品契约

1. 增加复杂度/策略输出 schema，并校验 DAG、重复 key、未知依赖和环。
2. 增加归档、删除、Task 级暂停/恢复/取消和删除影响确认。
3. 将 Issue 投影为图节点，补充 Blocks 边、关键路径、阻塞集合和 Ready 集合。
4. 补齐 Inspector 的依赖上下游、实时 Session/工具输出、规划理由和人工请求详情。
5. 将运行改为异步 job：`POST /run` 快速返回 runId，通过事件推送进度、完成和失败。
6. 扩充 Task Result 状态与字段，记录 usage、evidence、requests、assumptions 和 decisions。
7. 增加真实 StepCode RPC 契约/E2E 测试、浏览器 E2E、重启恢复、权限和预算测试。

### P2：规模化与部署

1. Dockerfile/Compose、CI、数据库迁移、健康检查和优雅关闭。
2. 对象存储、Worker Pool、队列、事件分区/归档和 WebSocket Hub。
3. 性能基准：50 Task/100 Session、首屏 <2 秒、事件 <500ms、长列表虚拟化。
4. 组织权限、多人协作、通知、导出和模板等 P1/P2 功能。

## 验证边界

- **已执行**：在仓库根目录运行 `pnpm check`。结果：4 个 workspace 包类型检查通过；37 个测试通过（adapter 15、web 10、server 12）；构建通过。Web 主 chunk 为 501.54 kB，出现 >500 kB 警告。
- **已执行专项探针**：使用 ScriptedAdapter 构造两个无依赖 Task，配置 `maxConcurrency=2`、`maxTokens=1`。输出为 `taskCount=2`、`maxConcurrentChildSessions=1`、`usedTokens=0`、`restartLost=true`，直接验证串行派发、预算未累计和内存重启丢失。
- **未验证**：未调用真实 StepCode 模型或凭据，未执行真实 RPC 端到端、浏览器 E2E、性能压测、安全渗透或生产部署；因此这些能力标记为“无法确认”或仅按源码判断。
- **未验证**：未测试删除/归档（接口不存在）、Task 取消（接口不存在）和 Checkpoint 恢复（实现不存在）。
- **基线限制**：分析时当前目录不是 Git 仓库，无法给出提交号或 diff 基线；PRD 本身仍为 Draft v0.1，部分开放问题（默认自治级别、Artifact 存储、worktree、Review 流程等）尚未收敛。
- **结论边界**：“已实现”表示存在对应源码并通过至少一个相关单元/模拟测试，不等于真实生产验收；“部分实现”表示核心片段存在，但 PRD 契约、运行边界或测试证据不完整。
