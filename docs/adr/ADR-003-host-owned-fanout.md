# ADR-003：Workspace Host 统一负责子任务 fan-out

- 状态：Accepted
- 日期：2026-11-30
- 决策：所有子 Session 由 Workspace Orchestrator 启动；Main Agent 通过工具请求派发，Child Agent 不再创建孙 Agent。

## 背景

StepCode 当前子 Agent fan-out 为一层，子进程会关闭 workflow、cron 和 goal，避免递归爆炸。

## 决策

- Main Agent 只调用 `workspace_dispatch_session`。
- Orchestrator 负责并发、预算、进程和生命周期。
- Child 发现问题时提交 Issue Report。
- Main Agent 决定是否创建新的兄弟任务或支线。

## 理由

- 与 StepCode 现有约束一致。
- 避免递归 fan-out 导致成本和并发失控。
- 让任务图、依赖和预算始终由 Host 掌握。
- 便于取消、审计和恢复。

## 影响

- 深层编排必须在 Workspace Host 层实现。
- Main Agent 工具需要返回派发结果和 SessionRef。
- Child 提示词必须明确“不要自行派生子 Agent”。
