# ADR-006：Main Agent 是计划权威，Host 是执行权威

- 状态：Accepted
- 日期：2026-11-30
- 决策：Main Agent 负责任务拆解、依赖和重规划；Workspace Host 负责任务状态、调度、权限、预算和 Session 生命周期。

## 背景

如果 Main Agent 直接操作数据库或进程，状态会失控；如果 Host 固定任务图，Agent 又无法动态适应执行结果。

## 决策

- Main Agent 通过 Workspace 工具表达计划意图。
- Host 校验意图、执行状态变更并返回结果。
- UI 只发送用户 Intent，由 Main Agent/Host 处理。
- Host 可以拒绝重复、越界、成环或超出预算的任务创建。

## 理由

- 保持 Agent 自主性，同时保证系统一致性。
- 让动态新建子任务成为受控能力。
- 避免 UI 和 Agent 各自维护一套任务状态。

## 影响

- 工具契约必须完整、幂等、可验证。
- Main Agent 需要理解工具返回的拒绝原因和重规划建议。
- Host 的策略引擎成为关键安全边界。
