# Step Workspace 实施计划

| 项目 | 内容 |
| --- | --- |
| 状态 | Draft v0.1 |
| 更新日期 | 2026-12-12 |
| 目标 | 将 PRD 和技术设计落地为可运行的 Workspace Host、Web 画布与 OpenCode Desktop 插件 |

> **当前进度**：P0 会话树与管理能力已落地，并完成 OpenCode V2 Server/GUI/RPC 插件接入。真实 RPC、消息历史、事件回放、BFF、WebSocket 和 Web 画布已联调；Desktop 侧栏与内嵌入口已完成构建。后续工作以多人协作、持久化增强和复杂编排为主。

## 1. 实施原则

1. 先打通最小闭环，再扩展能力。
2. 先验证 StepCode Adapter，再建设复杂编排。
3. 先单用户 Local Mode，再多用户 Server Mode。
4. 所有状态变更通过 Event 和 Snapshot。
5. 所有 Agent 执行使用 faux provider 和隔离资源测试。
6. 每个里程碑都有可演示产物和验收门禁。

## 2. 里程碑总览

| 里程碑 | 目标 | 核心产物 |
| --- | --- | --- |
| M0 | 技术基线 | 仓库骨架、协议 schema、ADR、CI |
| M1 | StepCode Adapter | RPC 进程管理、事件投影、Session 生命周期 |
| M2 | Workspace 后端 | Workspace、Plan、Task、Context、Artifact、Event |
| M3 | Main Agent 编排 | Workspace 扩展、动态子任务、调度、重规划 |
| M4 | Web 画布 | 目标输入、Canvas、Inspector、Session、Human Input |
| M5 | 场景验收 | 数仓和数据分析闭环、恢复、安全、部署 |

## 3. M0：技术基线

### 3.1 工作项

- 初始化 monorepo 或单包结构。
- 配置 TypeScript、Biome、Vitest、Playwright。
- 建立 `docs/` 文档索引。
- 将 PROTOCOLS.md 转为 TypeBox/Zod schema。
- 建立 Event schema 和版本规则。
- 建立 CI：lint、typecheck、unit、contract、build。

### 3.2 交付物

- `packages/contracts`：Workspace 领域类型和 schema。
- `apps/web`：前端骨架。
- `apps/server`：后端骨架。
- `packages/harness`：Harness 接口与多引擎适配器。
- CI 通过。

### 3.3 验收

- 协议 schema 可生成示例。
- Event envelope 校验测试通过。
- 文档链接和相对路径检查通过。
- 静态 Demo 保留为视觉基线。

## 4. M1：StepCode Adapter

### 4.1 工作项

- 实现严格 JSONL codec。
- 实现 StepCode 子进程管理。
- 实现 RPC 请求/响应关联。
- 实现事件订阅和增量获取。
- 实现 `agent_settled` 投影。
- 实现 `extension_ui_request/response` 桥接。
- 实现取消、超时、优雅关闭和进程清理。
- 实现 Adapter 接口和 faux StepCode 进程。

### 4.2 交付物

- `RpcStepCodeAdapter`。
- `StepCodeProcessRegistry`。
- Adapter contract tests。
- 故障注入测试。

### 4.3 验收

- 能启动一个 faux RPC Session 并接收事件。
- `agent_end` 不误报完成，`agent_settled` 正确结算。
- 取消后无残留进程。
- stdout 只解析协议帧，诊断走 stderr。
- 不使用真实 Provider。

## 5. M2：Workspace 后端

### 5.1 工作项

- 实现 Workspace、Goal、Plan、Task、Dependency。
- 实现 Event Log 和 Snapshot 投影。
- 实现 Context Packet 和 Artifact 元数据。
- 实现 REST API 和 WebSocket。
- 实现 SQLite 迁移和 PostgreSQL 兼容 schema。
- 实现幂等、乐观锁和审计。

### 5.2 交付物

- Workspace DB schema。
- Domain services。
- REST/WebSocket API。
- Event replay 工具。
- 备份和恢复脚本。

### 5.3 验收

- Workspace 刷新后可恢复。
- Event sequence 连续。
- 并发更新产生 version conflict，不丢更新。
- Artifact 版本不可变。
- Snapshot 可由 Event 重建。

## 6. M3：Main Agent 编排

### 6.1 工作项

- 实现 Workspace Extension。
- 实现本地控制通道。
- 实现 Main Agent 工具 schema。
- 实现复杂度评估和初始拆解。
- 实现动态新建子任务。
- 实现 Ready 调度、预算和并发。
- 实现 Issue/Branch 和 Stale 传播。
- 实现 Human Input Request。
- 实现 Checkpoint 和恢复。

### 6.2 交付物

- Main Control Session。
- Orchestrator。
- Workspace 工具集。
- 数仓和分析任务图模板。
- 编排集成测试。

### 6.3 验收

- 用户只输入 Goal，Main Agent 自动生成任务图。
- 至少两个独立任务并行执行。
- 执行中发现 Issue 后动态创建 Fix Branch。
- 新任务自动获得 Brief、Context、依赖和验收。
- 低风险任务自主创建；越界任务请求人工确认。
- 上游 Artifact 更新后下游正确 Stale。
- 取消和恢复不丢失状态。

## 7. M4：Web 画布

### 7.1 工作项

- 目标输入和 Workspace 列表。
- React Flow 画布。
- 自定义 Node 和 Edge。
- Inspector。
- Session 实时视图。
- Human Input Modal。
- WebSocket 重连和 Event 补洞。
- 列表视图和 Focus 模式。
- 响应式和可访问性。

### 7.2 交付物

- Web App。
- 视觉回归截图。
- E2E 测试。
- Demo 到生产组件迁移说明。

### 7.3 验收

- 画布实时显示 Plan 和 Task 变化。
- 节点选择、缩放、筛选正常。
- Session 流式输出不阻塞 UI。
- 人工回答后 Task 自动恢复。
- 断线重连后状态一致。
- 键盘和 List View 可完成关键操作。

## 8. M5：场景验收与部署

### 8.1 数仓场景

- 自动生成 Schema、ODS、DWD、质量、汇总任务。
- 识别数据依赖。
- 发现主键重复并创建 Fix Branch。
- 请求一次人工口径决策。
- Plan v2 重跑受影响任务。
- 输出代码、测试和质量报告。

### 8.2 数据分析场景

- 自动拆解提取、质量、趋势、渠道、汇总。
- 独立 Part 并行。
- 数据问题只阻塞相关汇总。
- 最终结论包含证据和 caveat。

### 8.3 运维

- Local Mode 一键启动。
- Server Mode Docker Compose。
- 日志、指标、备份和恢复。
- 升级和回滚文档。
- 安全审查。

### 8.4 验收

- `pnpm check`、`pnpm test`、E2E 全部通过。
- 无真实账号或付费模型依赖。
- 故障注入通过。
- 部署文档可复现。
- 回滚演练成功。

## 9. 工作流

### 9.1 开发流程

1. 从 Issue 和 PRD 需求开始。
2. 先写契约和失败测试。
3. 实现最小垂直切片。
4. 运行 focused tests。
5. 更新协议或架构文档。
6. Code review。
7. 合并前运行完整 check/test。

### 9.2 文档同步

- 公共接口变化更新 PROTOCOLS.md。
- 数据变化更新 DATA_MODEL.md。
- 状态和调度变化更新 WORKSPACE_RUNTIME.md。
- 部署变化更新 DEPLOYMENT.md。
- 产品行为变化更新 PRD.md。

## 10. 测试策略

| 层 | 测试 |
| --- | --- |
| Contract | Event、工具、REST schema |
| Unit | 状态机、调度、依赖、预算、幂等 |
| Adapter | faux RPC 进程、协议、取消、崩溃 |
| Integration | Workspace + Orchestrator + Adapter |
| E2E | 目标到交付完整流程 |
| Visual | 画布、Inspector、Modal、窄屏 |
| Fault | 乱序、重复、断连、进程退出、存储失败 |

所有测试使用：

- faux provider。
- 临时目录。
- 本地端口。
- 模拟时钟。
- 隔离环境变量。

## 11. 角色与职责

| 角色 | 职责 |
| --- | --- |
| 产品 | PRD、场景、验收 |
| 架构 | 协议、运行时、ADR |
| 后端 | Domain、DB、API、Orchestrator |
| Adapter | StepCode 集成、进程、协议 |
| 前端 | Web App、画布、Session UI |
| QA | Contract、E2E、故障注入 |
| SRE | 部署、监控、备份、安全 |

## 12. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| StepCode RPC 行为变化 | Adapter contract tests、版本固定 |
| Main Agent 工具误用 | Schema、幂等、Policy、拒绝原因 |
| 动态任务爆炸 | 预算、并发、重复检测、人工确认 |
| 状态不一致 | Event + Snapshot、乐观锁、sequence |
| 前端实时事件过载 | 批量推送、虚拟化、背压 |
| 成本失控 | 预算 Ledger、模型策略、重试上限 |
| 安全边界错误 | 双层 Policy、隔离 Worker、最小权限 |
| 范围过大 | 里程碑门禁、MVP 优先、P1/P2 分离 |

## 13. 完成定义

Step Workspace MVP 完成当且仅当：

- 用户只需输入 Goal Brief。
- Main Agent 自动建图并动态管理子任务。
- 数仓和分析两个场景可完整运行。
- 人工输入是结构化、可恢复的异常协作。
- Web 画布、Inspector 和 Session 视图状态一致。
- 所有状态变更可审计、可恢复。
- Local Mode 可部署，Server Mode 有明确方案。
- 文档、测试、CI 和部署脚本齐全。
