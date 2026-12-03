# Step Workspace 数据模型

| 项目 | 内容 |
| --- | --- |
| 状态 | Draft v0.1 |
| 更新日期 | 2026-11-30 |
| MVP 存储 | SQLite |
| 生产存储 | PostgreSQL |

## 1. 建模原则

1. Workspace 领域状态与 StepCode Session JSONL 分离。
2. Event 是事实源，Snapshot 是投影。
3. 所有业务对象携带 `workspaceId`。
4. 所有版本化对象不可变。
5. 删除优先软删除，保留审计和恢复能力。
6. 外部输入在边界校验，内部类型保持严格。

## 2. ER 图

```mermaid
erDiagram
    WORKSPACE ||--|| GOAL : owns
    WORKSPACE ||--o{ PLAN_VERSION : contains
    PLAN_VERSION ||--o{ TASK : contains
    TASK ||--o{ TASK_DEPENDENCY : has
    TASK ||--o{ SESSION : executes
    TASK ||--o{ ATTEMPT : records
    TASK }o--o{ ARTIFACT : produces
    TASK ||--o{ CONTEXT_PACKET : receives
    WORKSPACE ||--o{ CONTEXT_PACKET : owns
    WORKSPACE ||--o{ ARTIFACT : owns
    WORKSPACE ||--o{ DECISION : records
    TASK ||--o{ ISSUE : reports
    ISSUE ||--o| BRANCH : resolved_by
    TASK ||--o{ BRANCH : originates
    WORKSPACE ||--o{ HUMAN_INPUT_REQUEST : requests
    HUMAN_INPUT_REQUEST ||--o| DECISION : produces
    WORKSPACE ||--o{ EVENT : records
    WORKSPACE ||--o{ CHECKPOINT : checkpoints
    WORKSPACE ||--o{ BUDGET_LEDGER : accounts
```

## 3. Workspace

```text
workspace
- id UUID PK
- name TEXT
- root_path TEXT
- status TEXT
- autonomy_level TEXT
- policy_json JSON
- current_plan_version_id UUID NULL
- created_by TEXT
- created_at TIMESTAMP
- updated_at TIMESTAMP
- archived_at TIMESTAMP NULL
- deleted_at TIMESTAMP NULL
- version INTEGER
```

索引：

- `workspace(status, updated_at)`
- `workspace(created_by, archived_at)`

## 4. Goal

```text
goal
- id UUID PK
- workspace_id UUID FK UNIQUE
- objective TEXT
- success_criteria JSON
- non_goals JSON
- constraints JSON
- acceptance_json JSON
- version INTEGER
- created_at TIMESTAMP
- updated_at TIMESTAMP
```

## 5. Plan Version

```text
plan_version
- id UUID PK
- workspace_id UUID FK
- version INTEGER
- reason TEXT
- graph_json JSON
- created_by TEXT
- created_at TIMESTAMP
- UNIQUE(workspace_id, version)
```

`graph_json` 是完整任务图快照，用于快速恢复和展示。Task 表是规范化事实来源。

## 6. Task

```text
task
- id UUID PK
- workspace_id UUID FK
- plan_version_id UUID FK
- parent_task_id UUID NULL FK
- origin_task_id UUID NULL FK
- client_task_id TEXT NULL
- type TEXT
- title TEXT
- objective TEXT
- brief_json JSON
- status TEXT
- health TEXT
- waiting_reason TEXT NULL
- output_contract_json JSON
- acceptance_criteria_json JSON
- risk_level TEXT
- progress INTEGER
- current_session_id UUID NULL
- active_attempt_id UUID NULL
- context_packet_id UUID NULL
- version INTEGER
- created_at TIMESTAMP
- updated_at TIMESTAMP
- started_at TIMESTAMP NULL
- completed_at TIMESTAMP NULL
- deleted_at TIMESTAMP NULL
- UNIQUE(workspace_id, client_task_id)
```

索引：

- `task(workspace_id, status, health)`
- `task(workspace_id, parent_task_id)`
- `task(workspace_id, updated_at)`
- `task(current_session_id)`

## 7. Dependency

```text
task_dependency
- id UUID PK
- workspace_id UUID FK
- from_task_id UUID FK
- to_task_id UUID FK
- kind TEXT
- required BOOLEAN
- artifact_contract_json JSON NULL
- version_constraint TEXT NULL
- failure_policy TEXT
- created_at TIMESTAMP
- UNIQUE(from_task_id, to_task_id, kind)
```

约束：

- 禁止 `from_task_id = to_task_id`。
- 创建时必须检测循环依赖。
- `required=false` 不阻塞 Ready 计算。

## 8. Session

```text
session
- id UUID PK
- workspace_id UUID FK
- task_id UUID FK NULL
- role TEXT
- step_session_id TEXT
- step_session_file TEXT NULL
- adapter_type TEXT
- protocol_version TEXT
- step_version TEXT
- model_provider TEXT
- model_id TEXT
- thinking_level TEXT
- status TEXT
- pid INTEGER NULL
- cwd TEXT
- env_ref TEXT NULL
- last_event_sequence INTEGER
- started_at TIMESTAMP
- settled_at TIMESTAMP NULL
- closed_at TIMESTAMP NULL
- last_error_json JSON NULL
- UNIQUE(adapter_type, step_session_id)
```

索引：

- `session(workspace_id, task_id, status)`
- `session(step_session_id)`
- `session(status, settled_at)`

Session 不保存完整消息；消息和工具轨迹由 StepCode Session JSONL 持有。

## 9. Attempt

```text
attempt
- id UUID PK
- workspace_id UUID FK
- task_id UUID FK
- session_id UUID FK
- attempt_number INTEGER
- status TEXT
- failure_json JSON NULL
- usage_json JSON
- started_at TIMESTAMP
- settled_at TIMESTAMP NULL
- UNIQUE(task_id, attempt_number)
```

重试创建新 Attempt，不覆盖原 Attempt。

## 10. Artifact

```text
artifact
- id UUID PK
- workspace_id UUID FK
- producer_task_id UUID NULL FK
- type TEXT
- name TEXT
- uri TEXT
- version TEXT
- hash TEXT
- schema_json JSON NULL
- summary TEXT
- sensitivity TEXT
- size_bytes INTEGER NULL
- created_at TIMESTAMP
- expires_at TIMESTAMP NULL
- deleted_at TIMESTAMP NULL
- UNIQUE(workspace_id, type, name, version)
```

索引：

- `artifact(workspace_id, producer_task_id)`
- `artifact(workspace_id, type, name)`
- `artifact(hash)`

## 11. Context Packet

```text
context_packet
- id UUID PK
- workspace_id UUID FK
- task_id UUID FK NULL
- version INTEGER
- goal_refs_json JSON
- project_refs_json JSON
- artifact_refs_json JSON
- decision_refs_json JSON
- constraints_json JSON
- assumptions_json JSON
- snippets_json JSON
- content_hash TEXT
- created_at TIMESTAMP
- UNIQUE(workspace_id, task_id, version)
```

Context Packet 内容不可变；修改创建新版本。

## 12. Decision

```text
decision
- id UUID PK
- workspace_id UUID FK
- statement TEXT
- rationale TEXT
- source TEXT
- source_request_id UUID NULL
- affected_task_ids_json JSON
- artifact_refs_json JSON
- created_by TEXT
- created_at TIMESTAMP
```

## 13. Issue

```text
issue
- id UUID PK
- workspace_id UUID FK
- task_id UUID FK
- kind TEXT
- severity TEXT
- status TEXT
- summary TEXT
- evidence_json JSON
- impacted_task_ids_json JSON
- blocking BOOLEAN
- suggested_action TEXT
- resolution_json JSON NULL
- created_at TIMESTAMP
- resolved_at TIMESTAMP NULL
```

索引：

- `issue(workspace_id, status, severity)`
- `issue(task_id)`

## 14. Branch

```text
branch
- id UUID PK
- workspace_id UUID FK
- origin_task_id UUID FK
- issue_id UUID NULL FK
- task_id UUID FK
- reason TEXT
- status TEXT
- result_artifact_refs_json JSON
- created_at TIMESTAMP
- merged_at TIMESTAMP NULL
```

## 15. Human Input Request

```text
human_input_request
- id UUID PK
- workspace_id UUID FK
- question TEXT
- context TEXT
- options_json JSON
- recommendation TEXT NULL
- impact TEXT
- blocking_scope_json JSON
- default_behavior TEXT
- status TEXT
- requested_by TEXT
- answered_by TEXT NULL
- answer_json JSON NULL
- decision_id UUID NULL
- created_at TIMESTAMP
- deadline_at TIMESTAMP NULL
- answered_at TIMESTAMP NULL
- expired_at TIMESTAMP NULL
```

索引：

- `human_input_request(workspace_id, status, deadline_at)`

## 16. Event

```text
event
- id UUID PK
- workspace_id UUID FK
- sequence BIGINT
- type TEXT
- schema_version INTEGER
- plan_version_id UUID NULL
- task_id UUID NULL
- session_id UUID NULL
- run_id TEXT NULL
- payload_json JSON
- created_at TIMESTAMP
- UNIQUE(workspace_id, sequence)
- UNIQUE(workspace_id, id)
```

索引：

- `event(workspace_id, sequence)`
- `event(workspace_id, type, created_at)`
- `event(task_id, sequence)`
- `event(session_id, sequence)`

Event 只追加，不更新。

## 17. Checkpoint

```text
checkpoint
- id UUID PK
- workspace_id UUID FK
- plan_version_id UUID
- state_json JSON
- event_sequence BIGINT
- created_at TIMESTAMP
- reason TEXT
```

## 18. Budget Ledger

```text
budget_ledger
- id UUID PK
- workspace_id UUID FK
- task_id UUID NULL
- session_id UUID NULL
- attempt_id UUID NULL
- entry_type TEXT
- input_tokens BIGINT
- output_tokens BIGINT
- cached_input_tokens BIGINT
- cost_micros BIGINT
- wall_clock_ms BIGINT
- created_at TIMESTAMP
```

索引：

- `budget_ledger(workspace_id, created_at)`
- `budget_ledger(task_id, created_at)`

## 19. Snapshot

```text
workspace_snapshot
- workspace_id UUID PK FK
- last_event_sequence BIGINT
- state_json JSON
- updated_at TIMESTAMP
```

Snapshot 可由 Event 重建，不是事实源。

## 20. 关键不变量

1. 同一 Task 最多一个 Active Session。
2. Running Task 必须存在 Active Attempt。
3. Done Task 必须满足验收标准或有明确 caveat。
4. Dependency 图不得有环。
5. Artifact 版本不可变。
6. Context Packet 版本不可变。
7. Human Input 回答只能接受一次。
8. Event sequence 连续且单调。
9. 删除 Workspace 不得删除 StepCode Session，除非用户显式选择。
10. Session 消息内容不复制到 Workspace DB。

## 21. 迁移策略

- 使用顺序迁移，每次迁移只做一件事。
- MVP 使用 SQLite，生产 PostgreSQL 共享 schema。
- JSON 字段必须记录 schema version。
- 新增字段默认可选，避免破坏旧 Event 和 Snapshot。
- 大表分区和归档在 P1 考虑。
- 迁移前自动备份；失败回滚到上一 schema。

