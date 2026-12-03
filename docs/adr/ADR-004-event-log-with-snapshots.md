# ADR-004：Event Log + Snapshot 的 Workspace 状态存储

- 状态：Accepted
- 日期：2026-11-30
- 决策：Workspace 领域状态采用追加式 Event Log，并通过 Snapshot 加速读取。

## 背景

Workspace 需要审计、重放、恢复和实时 UI。只保存最新状态会丢失计划变化和决策历史。

## 决策

- 所有领域写操作先写 Event，再更新 Snapshot。
- Event 包含 `workspaceId`、`planVersion`、`taskId`、`sessionId`、`runId`、`sequence`。
- Snapshot 是投影，不是事实源。
- WebSocket 推送 Event，客户端按 sequence 补洞。

## 理由

- 可审计 Main Agent 的每次拆解和重规划。
- 支持崩溃恢复和事件重放。
- 便于定位迟到事件和状态冲突。
- 不依赖 StepCode Session JSONL 作为 Workspace 任务图存储。

## 影响

- 需要定义 Event schema 和版本。
- Snapshot 重建逻辑必须确定性。
- 存储和保留策略需要管理。
