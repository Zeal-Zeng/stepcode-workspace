# ADR-001：Step Workspace 作为独立 Workspace Host

- 状态：Accepted
- 日期：2026-11-30
- 决策：Step Workspace 不 fork StepCode，也不修改其 Agent Loop，而是通过公开 RPC/SDK 接口作为独立 Host 运行。

## 背景

StepCode 已具备 Agent Loop、Session、工具、Provider 和权限能力，但缺少项目级任务图、上下文编排、产物管理和 Web 画布。

## 选项

1. 在 StepCode 仓库内直接增加 Web UI 和 Workspace 状态。
2. Fork StepCode 后扩展。
3. 建立独立 Workspace Host，通过 RPC/SDK 调用 StepCode。

## 决策

选择选项 3。

## 理由

- 保持 StepCode 核心简洁和可升级。
- Workspace 可以独立开发、部署和替换执行引擎。
- Web、Desktop、CLI 可以共享同一 Workspace Host。
- 避免把产品任务图塞进通用 Agent Loop。
- 降低对 StepCode 内部源码和 `dist` 布局的依赖。

## 影响

- 需要 Adapter 和协议契约测试。
- 跨进程 Session 生命周期更复杂。
- Workspace 与 StepCode 的版本兼容需要明确管理。
