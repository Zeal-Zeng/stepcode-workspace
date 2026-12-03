# ADR-005：显式 Context Packet 与 Artifact 共享

- 状态：Accepted
- 日期：2026-11-30
- 决策：任务之间默认不共享完整 transcript，只共享版本化 Context Packet 和 Artifact 引用。

## 背景

多 Agent 直接共享聊天记录会导致上下文膨胀、秘密泄露、上下文污染和成本上升。

## 决策

- 父任务向子任务发送 Context Packet。
- 子任务返回 Task Result，不默认回传完整 transcript。
- 兄弟任务通过 Artifact 协作。
- Main Agent 可以按需读取子 Session 细节。
- Artifact 和 Context Packet 都不可变版本化。

## 理由

- 控制 Token 成本。
- 明确任务输入输出边界。
- 支持 Stale 传播和精确重跑。
- 降低敏感数据扩散风险。

## 影响

- 需要 Artifact Registry 和 Context Service。
- Task Result 必须结构化。
- 某些场景需要额外的“读取会话细节”工具。
