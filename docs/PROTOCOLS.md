# Step Workspace 协议设计

| 项目 | 内容 |
| --- | --- |
| 状态 | Draft v0.1 |
| 更新日期 | 2026-11-30 |
| 适用组件 | Web App、Workspace Backend、Main Agent Extension、StepCode Adapter |

## 1. 协议分层

1. **用户意图层**：Web → Backend 的 REST/WebSocket。
2. **Workspace 领域层**：Task、Plan、Context、Artifact、Decision、Issue、Human Input。
3. **Main Agent 工具层**：Main Agent → Workspace Host。
4. **StepCode 适配层**：Workspace Adapter → StepCode RPC/SDK。
5. **执行事件层**：StepCode Session → Adapter → Workspace Event → WebSocket。

各层独立版本化，不共享内部类型。

## 2. 通用 Envelope

### 2.1 Workspace Event

```json
{
  "id": "evt_01J...",
  "type": "task.state_changed",
  "workspaceId": "ws_123",
  "planVersionId": "plan_3",
  "taskId": "task_123",
  "sessionId": "session_123",
  "runId": "run_123",
  "sequence": 1042,
  "timestamp": "2026-11-30T12:00:00.000Z",
  "payload": {
    "from": "running",
    "to": "waiting",
    "reason": "human_input"
  }
}
```

约束：

- `id` 全局唯一。
- `sequence` 在 Workspace 内单调递增。
- `timestamp` 为 ISO 8601 UTC。
- `payload` 必须通过 schema 校验。
- Event 不可变，后续修正创建新 Event。

### 2.2 工具请求

```json
{
  "workspaceId": "ws_123",
  "agentRunId": "run_main_123",
  "planVersionId": "plan_3",
  "idempotencyKey": "toolcall_123",
  "input": {}
}
```

### 2.3 工具响应

```json
{
  "ok": true,
  "code": "created",
  "data": {},
  "warnings": [],
  "nextActions": []
}
```

失败响应：

```json
{
  "ok": false,
  "code": "requires_human_confirmation",
  "message": "New task exceeds the workspace budget",
  "details": {
    "currentBudget": 820000,
    "requestedBudget": 300000,
    "limit": 1000000
  }
}
```

## 3. Workspace Event 目录

| Event | 触发条件 | 主要 payload |
| --- | --- | --- |
| `workspace.created` | Workspace 创建 | name、rootPath、policy |
| `workspace.state_changed` | Workspace 生命周期变化 | from、to、reason |
| `goal.updated` | Goal Brief 更新 | version、changedFields |
| `plan.created` | 初次计划 | planVersionId、taskIds |
| `plan.replanned` | 动态重规划 | reason、added、removed、changedDependencies |
| `task.created` | 新任务 | task、parentId、reason |
| `task.state_changed` | 任务状态变化 | from、to、reason |
| `task.health_changed` | 健康度变化 | from、to、reason |
| `task.staled` | 上游产物变化 | staleArtifactIds、impactedTaskIds |
| `session.started` | StepCode Session 启动 | sessionId、model、pid |
| `session.progress` | 实时进度 | eventType、summary、usage |
| `session.settled` | Session 完整结束 | outcome、failure、usage |
| `session.failed` | 进程或协议失败 | error、retryable |
| `artifact.created` | 产物登记 | artifact |
| `artifact.versioned` | 产物新版本 | artifactId、version、hash |
| `issue.created` | 问题创建 | issue、impactedTaskIds |
| `issue.resolved` | 问题解决 | issueId、resolution |
| `branch.created` | 支线创建 | branch、originTaskId |
| `branch.merged` | 支线合并 | branchId、artifactRefs |
| `context.created` | Context Packet 创建 | contextPacketId、version |
| `context.updated` | Context Packet 更新 | contextPacketId、version、reason |
| `decision.recorded` | 决策记录 | decision |
| `human_input.requested` | 人工请求 | request |
| `human_input.answered` | 人工回答 | requestId、decision |
| `human_input.expired` | 人工请求过期 | requestId |
| `budget.threshold_reached` | 预算阈值 | scope、used、limit、ratio |
| `workspace.completed` | 最终交付 | artifactRefs、summary |

## 4. Main Agent 工具

### 4.1 `workspace_inspect`

输入：

```json
{
  "include": ["goal", "tasks", "dependencies", "artifacts", "issues", "decisions"]
}
```

输出：

```json
{
  "goal": {},
  "currentPlanVersionId": "plan_3",
  "tasks": [],
  "dependencies": [],
  "artifacts": [],
  "issues": [],
  "decisions": [],
  "budget": {},
  "capabilities": {}
}
```

### 4.2 `workspace_create_plan`

输入：

```json
{
  "reason": "initial decomposition",
  "tasks": [
    {
      "clientTaskId": "schema",
      "title": "确认 ODS Schema",
      "objective": "...",
      "parentClientId": "goal",
      "dependsOn": [],
      "outputContract": {},
      "acceptanceCriteria": [],
      "suggestedModel": "step-3.7-flash"
    }
  ],
  "dependencies": [
    { "from": "schema", "to": "ods", "kind": "depends_on" }
  ]
}
```

输出：

```json
{
  "planVersionId": "plan_1",
  "taskIds": {},
  "warnings": [],
  "rejectedTasks": []
}
```

### 4.3 `workspace_create_task`

输入：

```json
{
  "reason": "isolate duplicate-key investigation",
  "type": "branch",
  "title": "重复主键修复支线",
  "objective": "...",
  "parentTaskId": "task_dwd",
  "originTaskId": "task_dwd",
  "dependsOn": [],
  "contextPacket": {},
  "outputContract": {},
  "acceptanceCriteria": [],
  "budget": { "maxTokens": 120000 },
  "risk": "medium"
}
```

输出：

```json
{
  "code": "created",
  "task": {},
  "planVersionId": "plan_2",
  "requiresDispatch": true
}
```

可能代码：`created`、`merged`、`rejected`、`requires_human_confirmation`。

### 4.4 `workspace_update_task`

输入：

```json
{
  "taskId": "task_123",
  "expectedVersion": 4,
  "patch": {
    "title": "...",
    "acceptanceCriteria": []
  }
}
```

### 4.5 `workspace_add_dependency`

输入：

```json
{
  "fromTaskId": "task_a",
  "toTaskId": "task_b",
  "kind": "consumes",
  "artifactContract": {
    "type": "schema",
    "versionConstraint": ">=1"
  },
  "required": true
}
```

Host 必须检测循环依赖和无效版本约束。

### 4.6 `workspace_dispatch_session`

输入：

```json
{
  "taskId": "task_123",
  "contextPacketId": "ctx_123",
  "sessionOptions": {
    "model": "step-3.7-flash",
    "thinkingLevel": "medium",
    "cwd": "/workspace/project"
  },
  "prompt": "Task Brief..."
}
```

输出：

```json
{
  "sessionId": "session_123",
  "runId": "run_123",
  "state": "starting"
}
```

### 4.7 `workspace_send_context`

输入：

```json
{
  "taskId": "task_123",
  "contextPacketId": "ctx_124",
  "deliverAs": "steer",
  "reason": "new schema version"
}
```

### 4.8 `workspace_create_issue`

输入：

```json
{
  "taskId": "task_123",
  "kind": "data_quality",
  "severity": "high",
  "summary": "订单主键重复",
  "evidenceArtifactRefs": ["artifact_123"],
  "impactedTaskIds": ["task_dwd", "task_quality"],
  "suggestedAction": "create_fix_branch",
  "blocking": true
}
```

### 4.9 `workspace_create_branch`

输入：

```json
{
  "originTaskId": "task_123",
  "issueId": "issue_123",
  "reason": "validate cleaning rule",
  "objective": "...",
  "contextPacket": {},
  "outputContract": {}
}
```

### 4.10 `workspace_request_human_input`

输入：

```json
{
  "question": "重复主键按哪个口径清洗？",
  "context": "...",
  "options": [
    { "id": "latest", "title": "按最新更新时间保留", "recommended": true },
    { "id": "all", "title": "保留全部并增加版本字段" }
  ],
  "recommendation": "latest",
  "impact": "...",
  "blockingScope": ["task_dwd", "task_quality", "task_summary"],
  "defaultBehavior": "pause_affected",
  "deadline": "2026-11-30T13:00:00.000Z"
}
```

### 4.11 `workspace_mark_artifact`

输入：

```json
{
  "taskId": "task_123",
  "type": "code",
  "uri": "file:///workspace/project/sql/dwd_order.sql",
  "version": "3",
  "hash": "sha256:...",
  "schema": {},
  "summary": "DWD order model",
  "sensitivity": "internal"
}
```

### 4.12 `workspace_replan`

输入：

```json
{
  "reason": "upstream schema changed",
  "staleTaskIds": ["task_quality"],
  "resumeTaskIds": ["task_dwd"],
  "dependencyChanges": []
}
```

### 4.13 `workspace_verify_completion`

输入：

```json
{
  "goalId": "goal_123",
  "requiredArtifactTypes": ["code", "test_results", "report"],
  "checks": ["tests_passed", "quality_passed", "no_blocking_issues"]
}
```

输出：

```json
{
  "complete": true,
  "evidence": [],
  "unresolvedIssues": [],
  "caveats": []
}
```

## 5. 核心消息结构

### 5.1 Task Brief

```json
{
  "taskId": "task_123",
  "objective": "完成 DWD 订单事实表",
  "inputs": [
    { "artifactId": "artifact_schema", "version": 1 }
  ],
  "constraints": ["不修改 ODS", "不访问生产环境"],
  "outputContract": {
    "artifacts": [
      { "type": "code", "name": "dwd_order.sql", "required": true },
      { "type": "test_results", "name": "dwd_order_test", "required": true }
    ],
    "evidence": ["tests_passed"]
  },
  "acceptanceCriteria": ["主键唯一", "金额校验通过", "测试通过"],
  "dependencies": [],
  "budget": { "maxTokens": 120000, "maxWallClockMs": 3600000 },
  "contextPacketId": "ctx_123"
}
```

### 5.2 Task Result

```json
{
  "taskId": "task_123",
  "attemptId": "attempt_2",
  "status": "completed_with_issues",
  "summary": "DWD 主体完成，但 ODS 存在重复主键",
  "artifactRefs": [
    { "artifactId": "artifact_dwd", "version": 3 }
  ],
  "evidence": [
    { "type": "test_results", "passed": 18, "failed": 0 }
  ],
  "issues": [
    { "issueId": "issue_123", "severity": "high", "blocking": true }
  ],
  "assumptions": ["订单状态以最新状态为准"],
  "decisions": ["decision_latest_status"],
  "requests": [],
  "usage": {
    "inputTokens": 82000,
    "outputTokens": 12000,
    "cost": 0.42
  }
}
```

`status`：`completed`、`completed_with_issues`、`blocked`、`failed`、`canceled`。

### 5.3 Issue Report

```json
{
  "issueId": "issue_123",
  "taskId": "task_123",
  "kind": "data_quality",
  "severity": "high",
  "summary": "订单主键重复",
  "evidence": [
    { "artifactId": "artifact_duplicate_keys", "version": 1 }
  ],
  "impactedTaskIds": ["task_dwd", "task_quality"],
  "suggestedAction": "create_fix_branch",
  "blocking": true
}
```

### 5.4 Human Input Request

```json
{
  "requestId": "hir_123",
  "workspaceId": "ws_123",
  "question": "重复主键按哪个口径清洗？",
  "context": "DWD 任务发现 ODS 订单表存在重复主键",
  "options": [
    { "id": "latest", "title": "按最新更新时间保留", "recommended": true },
    { "id": "all", "title": "保留全部并增加版本字段", "recommended": false }
  ],
  "recommendation": "latest",
  "impact": "影响历史追踪和下游 Schema",
  "blockingScope": ["task_dwd", "task_quality", "task_summary"],
  "defaultBehavior": "pause_affected",
  "status": "pending",
  "createdAt": "2026-11-30T12:00:00.000Z",
  "deadline": "2026-11-30T13:00:00.000Z"
}
```

### 5.5 Decision

```json
{
  "decisionId": "decision_123",
  "statement": "重复主键按最新更新时间保留",
  "rationale": "用户确认",
  "source": "human",
  "sourceRequestId": "hir_123",
  "affectedTaskIds": ["task_dwd", "task_fix"],
  "artifactRefs": [],
  "createdAt": "2026-11-30T12:05:00.000Z"
}
```

## 6. StepCode RPC 映射

| Workspace 动作 | StepCode RPC |
| --- | --- |
| 启动 Session | spawn `step --mode rpc --include-live-events` |
| 发送任务 | `prompt` |
| 运行中补充上下文 | `steer` 或 `follow_up` |
| 取消 | `abort` |
| 获取状态 | `get_state` |
| 获取消息 | `get_messages` |
| 增量获取记录 | `get_entries(since)` |
| 获取会话树 | `get_tree` |
| 切换会话 | `switch_session` |
| Fork | `fork` |
| 新建会话 | `new_session` |
| 导出 HTML | `export_html` |
| 扩展 UI | `extension_ui_request` / `extension_ui_response` |

### 6.1 事件映射

| StepCode Event | Workspace 投影 |
| --- | --- |
| `agent_start` | `session.progress` |
| `agent_end` | `session.progress`，不标记完成 |
| `agent_settled` | `session.settled` |
| `message_start` | `session.progress` |
| `message_update` | `session.progress`，实时帧 |
| `message_end` | `session.progress` + 记录消息 |
| `tool_execution_start` | `session.progress` |
| `tool_execution_update` | `session.progress`，实时帧 |
| `tool_execution_end` | `session.progress` + Tool 记录 |
| `compaction_start/end` | `session.progress` |
| `auto_retry_start/end` | `session.progress` |
| `queue_update` | `session.progress` |
| `extension_ui_request` | Human Input 或通知 |

### 6.2 完成判定

- `agent_end` 只表示一次低层运行结束。
- 只有 `agent_settled` 且无未处理队列、重试和压缩恢复，才能进入 Task Result 汇总。
- `agent_settled.failure` 必须记录，不能从 transcript 推断成功。
- 命令退出码、超时和信号读取 `details.execution`，不解析输出文本。
- `tool_execution_end.isError` 表示调用失败，不表示命令业务失败。

## 7. Workspace Extension 控制通道

### 7.1 请求

```json
{
  "type": "workspace_tool_call",
  "workspaceId": "ws_123",
  "agentRunId": "run_main_123",
  "toolCallId": "call_123",
  "toolName": "workspace_create_task",
  "input": {}
}
```

### 7.2 响应

```json
{
  "type": "workspace_tool_result",
  "toolCallId": "call_123",
  "ok": true,
  "result": {}
}
```

### 7.3 安全

- 控制通道只监听本地或 Worker 内网。
- 请求必须携带 Workspace token 和 agent identity。
- Extension 不能访问数据库、Provider 凭据或其他 Workspace。
- 超时、断连和取消必须关闭 pending request。

## 8. 错误模型

| Code | 含义 | 是否可重试 |
| --- | --- | --- |
| `invalid_input` | 参数或 schema 错误 | 否 |
| `not_found` | 对象不存在 | 否 |
| `version_conflict` | expectedVersion 不匹配 | 读取后重试 |
| `dependency_cycle` | 依赖成环 | 否 |
| `duplicate_task` | 与现有任务重复 | 否 |
| `budget_exceeded` | 超出预算 | 否，需调整预算 |
| `concurrency_exceeded` | 超出并发 | 稍后 |
| `requires_human_confirmation` | 需要人工确认 | 否 |
| `permission_denied` | Workspace Policy 拒绝 | 否 |
| `stepcode_unavailable` | StepCode 不可用 | 可重试 |
| `session_failed` | Session 执行失败 | 视 failure |
| `idempotency_conflict` | 同一 key 不同 payload | 否 |

## 9. 版本与兼容

- REST API 使用 `/v1`。
- WebSocket Event 包含 `schemaVersion`。
- Main Agent 工具通过名称和 schema 版本协商。
- StepCode Adapter 记录 `stepVersion` 和 `protocolVersion`。
- 不兼容变更必须升级主版本或提供新工具名。
- 旧 Event 必须长期可读；新字段只能可选追加。

## 10. 幂等与并发

- 所有写工具必须支持 `idempotencyKey`。
- Task 更新使用 `expectedVersion` 乐观锁。
- 同一 Task 同时只允许一个 Active Session；重试创建新 Attempt。
- Dispatch 使用 Task 状态锁，避免重复启动。
- Event sequence 用于客户端补洞和去重。
- 人工回答使用 `requestId` + `expectedStatus` 防止重复决策。

