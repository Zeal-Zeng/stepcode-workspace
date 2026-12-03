# Step Workspace 运行时设计

| 项目 | 内容 |
| --- | --- |
| 状态 | Draft v0.1 |
| 更新日期 | 2026-11-30 |
| 核心组件 | Orchestrator、Plan Service、Context Service、Artifact Service、Human Input Service、StepCode Adapter |

## 1. 运行时职责

Workspace Runtime 负责：

- 维护 Task 状态机。
- 计算 Ready 队列。
- 启动、监控和停止 StepCode Session。
- 执行预算、并发和风险策略。
- 处理动态子任务和重规划。
- 传播 Context、Artifact 和 Decision。
- 处理人工输入、取消、失败和恢复。

运行时不实现 Agent Loop，也不替代 StepCode 的工具权限。

## 2. Task 状态机

```mermaid
stateDiagram-v2
    [*] --> Planned
    Planned --> Ready: dependencies satisfied
    Ready --> Running: dispatch admitted
    Running --> Waiting: dependency / human / budget / external
    Waiting --> Ready: condition resolved
    Running --> Review: result produced
    Review --> Done: verified
    Review --> Running: rework requested
    Running --> Failed: unrecoverable failure
    Waiting --> Failed: timeout or denied
    Planned --> Canceled
    Ready --> Canceled
    Running --> Canceled
    Waiting --> Canceled
    Review --> Canceled
    Done --> [*]
    Failed --> [*]
    Canceled --> [*]
```

### 2.1 状态转换规则

- 只有 Orchestrator 可以执行 `Ready → Running`。
- `Running → Waiting` 必须记录 `waitingReason`。
- `Waiting → Ready` 必须重新评估全部必需依赖。
- `Review → Done` 需要验收证据。
- `Done` 不直接回到 Running；重跑创建新 Attempt 或新 Task。
- 所有转换写 Event。

## 3. Ready 队列

Task 进入 Ready 当且仅当：

1. 状态为 Planned 或 Waiting。
2. 所有 `required=true` 的 DependsOn/Consumes 已满足。
3. 输入 Artifact 版本存在且未过期。
4. Context Packet 已生成。
5. 无未解决的高优先级 Blocking Issue。
6. 无 Pending Human Input 阻塞。
7. Workspace 未暂停或取消。
8. 预算和并发允许。

Ready 队列按以下优先级排序：

1. 关键路径任务。
2. 高优先级业务任务。
3. 被阻塞任务的下游解锁任务。
4. 创建时间最早的任务。

## 4. 调度器

### 4.1 调度循环

```text
while workspace.active:
  events = drain_event_queue()
  project_events(events)
  refresh_snapshots()
  mark_stale_tasks()
  resolve_waiting_tasks()
  compute_critical_path()
  ready = compute_ready_tasks()
  admit = apply_budget_and_concurrency(ready)
  for task in admit:
    dispatch_session(task)
  sleep_or_wait_for_event()
```

### 4.2 并发

- Workspace 级最大并发。
- Provider/模型级最大并发。
- 文件写冲突组串行。
- 外部资源锁。
- 子 Session 进程注册和清理。

### 4.3 预算

预算维度：

- Token。
- 成本。
- Wall clock。
- Session 数量。
- 人工等待时间。

预算在派发前预留，在 Session 结束后结算。正在运行的请求可能超出剩余预算，但不得启动新任务。

## 5. 依赖评估

### 5.1 DependsOn

Finish-to-start。上游 Done 后下游才 Ready。

### 5.2 Consumes

除完成状态外，还要求指定 Artifact 版本存在：

```text
consumer.versionConstraint >= producer.version
```

版本不满足时，消费者进入 Waiting，原因 `stale_input`。

### 5.3 Blocks

Issue 阻塞指定 Task。Issue 解决后自动重新评估。

### 5.4 Informs

软依赖，不阻塞 Ready，但进入 Context Packet。

### 5.5 循环依赖

创建依赖时执行 DFS 检测。发现环则拒绝，并返回最短环路径。

## 6. 动态新建子任务

### 6.1 触发评估

Main Agent 调用 `workspace_create_task` 时，Runtime 执行：

1. Schema 校验。
2. 重复检测。
3. 独立性判断。
4. 依赖成环检测。
5. 预算和并发检查。
6. 风险评估。
7. 父任务和产物归属检查。

### 6.2 结果

- `created`：创建 Task，状态 Planned。
- `merged`：建议合并到现有 Task。
- `rejected`：拒绝并说明原因。
- `requires_human_confirmation`：创建 Pending Proposal，等待用户确认。

### 6.3 计划更新

创建成功后：

1. 写 `task.created` Event。
2. 创建新 Plan Version。
3. 更新 Snapshot。
4. 重算关键路径。
5. 推送到 WebSocket。
6. 如果依赖满足，进入 Ready。

## 7. 上下文编排

### 7.1 Packet 生成

Task 创建时生成初始 Context Packet：

- Goal Context 引用。
- 项目上下文引用。
- 输入 Artifact。
- Decision。
- Issue 和约束。
- 相关代码/Schema 摘要。

### 7.2 Packet 更新

以下变化创建新版本：

- Goal 或约束变化。
- 输入 Artifact 版本变化。
- 新 Decision。
- Issue 影响范围变化。
- 用户补充信息。

### 7.3 投递

- 任务未启动：使用最新 Packet。
- 任务运行中：通过 `steer` 投递变更摘要。
- 任务已完成：标记 Stale 或创建新 Task。

### 7.4 最小化

- 不自动共享完整 transcript。
- 不内联大 Artifact。
- 不传播秘密。
- Main Agent 可以请求读取特定 Session 片段，但必须记录访问原因。

## 8. Artifact 生命周期

```text
Registered → Versioned → Consumed → Stale → Archived
```

### 8.1 登记

Task Result 中引用的 Artifact 必须由 `workspace_mark_artifact` 登记。Host 校验：

- 文件存在或 URI 可访问。
- Hash 和版本。
- 生产者 Task。
- Schema 和摘要。
- 敏感级别。

### 8.2 版本

Artifact 不可变。新内容创建新版本，旧版本保留。

### 8.3 Stale 传播

当 Artifact 新版本产生：

1. 找到直接消费者。
2. 比较版本约束。
3. 标记不满足的 Task 为 Stale。
4. 递归找到间接消费者。
5. 写 `task.staled` Event。
6. Main Agent 决定重跑、合并或接受 caveat。

## 9. 人工输入

### 9.1 请求创建

Main Agent 调用 `workspace_request_human_input`。Host 校验：

- 问题是否无法从现有上下文解决。
- 是否有推荐选项。
- 阻塞范围是否最小。
- 是否超出自治级别。

### 9.2 阻塞策略

- `pause_affected`：只暂停 blockingScope。
- `pause_workspace`：暂停整个 Workspace。
- `continue_with_default`：使用默认值继续，但记录 caveat。

### 9.3 回答

- 只接受一次有效回答。
- 回答生成 Decision。
- 相关 Context Packet 创建新版本。
- Waiting Task 重新评估。
- Main Agent 收到 Decision 和 Plan 更新。

### 9.4 超时

- 发送提醒。
- 到期后按 defaultBehavior 处理。
- 记录 `human_input.expired`。

## 10. 取消与清理

### 10.1 Workspace 取消

1. 持久化 Canceled 状态。
2. 停止派发新任务。
3. 取消 Ready 和 Planned 任务。
4. 对 Running Session 发送 `abort`。
5. 等待 `agent_settled` 或超时。
6. 关闭 Adapter 进程。
7. 清理 pending Human Input 和工具请求。
8. 写 Event 和 Checkpoint。

### 10.2 Task 取消

同样只影响该 Task 和其下游，不停止无关任务。

### 10.3 迟到事件

迟到事件必须满足：

- `sessionId` 匹配。
- `runId` 匹配。
- `planVersion` 仍有效。
- Task 未进入替代状态。

否则只记录，不更新当前状态。

## 11. 失败与重试

### 11.1 失败类型

- 协议错误。
- 进程崩溃。
- Provider 错误。
- 工具调用失败。
- 任务验收失败。
- 预算超限。
- 人工拒绝。

### 11.2 重试策略

- Provider 瞬态错误由 StepCode 已有重试处理。
- Workspace 只重试幂等、可恢复的 Task。
- 有副作用且结果未知的调用不自动重试。
- 每次重试创建新 Attempt。
- 最大重试次数和退避由 Policy 配置。

### 11.3 Failure 传播

- Task Failed 不自动删除。
- 下游进入 Waiting 或 Failed。
- Main Agent 收到结构化 Failure。
- Issue/Branch 是否创建由 Main Agent 决定。

## 12. Checkpoint 与恢复

### 12.1 Checkpoint 时机

- Plan 更新后。
- 人工请求创建或回答后。
- Session 稳定后。
- 预算阈值。
- 定时快照。
- 正常关闭前。

### 12.2 恢复流程

1. 加载最新 Snapshot。
2. 重放其后 Event。
3. 重建 Task、Session、Artifact 和 Decision。
4. 检查 Running Session 进程。
5. 存活 Session 重新连接；失效 Session 标记 Failed。
6. 重算 Ready 和关键路径。
7. 恢复 Pending Human Input。
8. 通知 Main Agent 当前状态。

## 13. Main Agent 运行约束

Main Agent 系统提示必须包含：

- 用户目标和边界。
- 当前 Plan Version。
- 可用 Workspace 工具。
- 动态新建子任务的判断标准。
- 不允许直接派生子 Agent。
- 人工输入的使用原则。
- 完成需要证据。

Main Agent 不得：

- 直接写数据库。
- 直接启动进程。
- 直接读取凭据。
- 绕过 Workspace Policy。
- 用 UI 文本推断 Task 完成。

## 14. 运行时测试

### 14.1 单元测试

- 状态转换。
- Ready 计算。
- 依赖成环。
- Stale 传播。
- 预算和并发。
- 幂等和版本冲突。
- 人工请求状态。

### 14.2 契约测试

- RPC JSONL codec。
- Event schema。
- Workspace 工具 schema。
- StepCode 版本兼容。
- 取消和进程退出。

### 14.3 故障注入

- StepCode 进程崩溃。
- WebSocket 断连。
- Event 重复和乱序。
- Artifact 存储失败。
- 人工请求超时。
- Backend 重启。

所有测试使用 faux provider、临时目录和模拟 StepCode 进程，不访问真实模型或账号。

