# ADR-002：MVP 优先使用 RPC JSONL Adapter

- 状态：Accepted
- 日期：2026-11-30
- 决策：MVP 使用 `step --mode rpc --include-live-events`，SDK stdio 作为 P1，in-process SDK 作为 P2。

## 背景

StepCode 提供 RPC、SDK stdio 和 in-process SDK 三种集成方式。

## 理由

RPC 的优势：

- 协议简单，JSONL 易于调试和契约测试。
- 与 StepCode TUI、subagent 使用的路径一致。
- 天然隔离进程，崩溃不会拖垮 Workspace Backend。
- 不要求 Workspace 安装内部 TypeScript 包。

SDK stdio 的优势是能力更完整，但需要维护长度前缀协议、权限回调和 hooks 协商。in-process SDK 性能更好，但耦合和升级成本更高。

## 决策

- Adapter 接口保持传输无关。
- MVP 只实现 RPC Adapter。
- P1 增加 SDK stdio Adapter。
- P2 按性能需求增加 in-process Adapter。

## 影响

- MVP 的扩展 UI 通过 `extension_ui_request/response` 实现。
- 需要严格 JSONL codec，不能使用通用 `readline`。
- 实时帧必须显式开启 `--include-live-events`。
