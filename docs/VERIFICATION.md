# Step Workspace 验证记录

| 项目 | 内容 |
| --- | --- |
| 验证日期 | 2026-12-12 |
| OpenCode | 2.5.0 |
| Node.js | 22.23.2 |
| 包管理 | Corepack + pnpm 9.15.9 |
| BFF 地址 | `http://127.0.0.1:8788` |

> 本机 `127.0.0.1:8787` 已被 2026-12-04 启动的旧 Workspace 服务占用，因此本次联调使用 `8788`，未停止或修改旧服务。

## 1. 全仓库门禁

执行：

```bash
corepack pnpm check
```

结果：**通过**。

- 类型检查：`contracts`、`harness`、`opencode-plugin`、`server`、`web` 全部通过。
- 测试：154 个全部通过。
  - Web：33
  - Harness：45
  - OpenCode Plugin：12
  - Server：64
- 构建：
  - Web：`dist/assets/index-BWqiq8rf.js`，516.25 kB
  - Desktop GUI：`packages/opencode-plugin/dist/gui-experimental.cjs`，109.20 kB
  - Server / Contracts / Harness：TypeScript 构建通过

非阻塞警告：

- Web 主 chunk 超过 500 kB。
- React Compiler 的模块级 `use no memo` 指令提示。
- Zod 源码中的 Rollup 注释位置提示。
- Node.js 22 的 `node:sqlite` 实验性提示。

## 2. 真实 OpenCode RPC

通过 `connectOpencodeWorkspace()` 连接本机 OpenCode Service，验证：

- `listWorkspaces` / `getWorkspace` 返回插件 Workspace。
- `createNode` 创建原生 OpenCode Session，并返回 `harnessSessionId`。
- 节点执行完成后状态为 `completed`，消息历史包含真实 user / assistant 内容。
- `renameNode` 同步修改原生 Session 标题。
- `setNodeArchived` 写入归档时间并产生事件。
- `getEvents` 能回放 Workspace 事件。

状态投影回归：OpenCode 的 `time.busy` 是历史时间戳，不会在完成后删除；插件现在优先根据 `outcome` / `time.idle` 判断完成状态，避免节点一直显示“运行中”。

工具明细回归：通过真实 Session `ses_da16810dbffefUnwpD3LTLf0EW` 的 `message.list` 读取历史，经 `toNativeMessage()` 和 `canvasMessages()` 映射后，`shell` 调用保留完整 `command`、输出 `ok\n--- scan other_agent 提交 ---\n`、`toolStatus: completed` 和 `toolExitCode: 0`；运行中的调用保留输入参数并显示 `running`。映射不读取 `opencode.db`。

## 3. BFF 与 WebSocket

执行：

```bash
PORT=8788 WORKSPACE_BACKEND=opencode corepack pnpm --filter @step-workspace/server start
corepack pnpm exec tsx .tmp/verify-bff-ws.ts
```

结果：

```json
{"streamedEvent":"evt_d4e49530-d085-4a13-af5c-b14ea63febe9","streamedType":"canvas.node_renamed","historyEvents":1,"lastSequence":35}
```

验证点：

- REST 契约正确映射到插件 RPC。
- Zod 输入校验返回 HTTP 400。
- RPC `not_found` 映射为 HTTP 404，`conflict` 映射为 HTTP 409。
- 真实请求不存在的 Workspace 返回 HTTP 404，并保留插件错误消息；已修复 RPC 声明错误缺少 `data` 时被 OpenCode 包装为 `rpc.internal` 的问题。
- WebSocket 实时收到 `canvas.node_renamed`。
- 同一事件可通过 `GET /api/workspaces/:id/events?after=...` 回放。
- 工具明细热加载后，测试 Workspace 的 25 条工具记录全部带有 `toolInput` 和 `toolOutput`；示例 `shell` 记录包含 `corepack pnpm exec tsx .tmp/verify-bff-ws.ts`、BFF/WebSocket 验证输出和退出码 0。

## 4. Web 画布

通过浏览器打开 `http://127.0.0.1:8788/`，验证：

- 页面标题为 `Step Workspace — Session Canvas`。
- Workspace 导航显示测试 Workspace。
- 画布节点显示 `completed` 与 OpenCode 引擎徽标。
- Inspector 显示真实 user / assistant 消息历史。
- 工具组展开后显示每次调用的状态、命令/参数、输出、退出码和错误；长输出默认展示前 4000 字符，可手动展开完整内容。
- WebSocket 连接状态为“已连接”。
- 浏览器控制台无 error。

![OpenCode Web 画布联调](assets/opencode-web-verification.jpg)

## 5. Desktop GUI

已完成并验证：

- `gui.tsx` 注册命令面板入口、Session 侧栏菜单和侧栏 Panel。
- 侧栏展示 Workspace 列表、完整 Session 树、运行状态、消息数量和摘要。
- 订阅插件 `updated` 事件并自动刷新所选 Workspace。
- 点击 Session 节点通过 `ctx.tabs.open` 打开原生 OpenCode Session。
- 支持 `WebContentsView` 内嵌完整 Web 工作台，因此工具调用明细与 Web Inspector 一致。
- GUI bundle 通过 Vite 预设构建为单个 CommonJS 文件。

原生 Desktop 窗口的视觉检查需在 OpenCode Desktop 中执行命令 **Open Step Workspace**；当前 Shell 环境完成的是 GUI 类型检查、构建和插件热加载验证。

## 6. data-agent 改动合并

2026-12-12 从 `data-agent:/data/project/step-workspace` 合并未推送提交 `f556cd0`（`feat(workspace): 支持多执行引擎与会话模型选择`）。以该提交父版本为基线做三方合并，保留本地 OpenCode 插件、BFF 和 Desktop 改动。

合入内容：

- StepCode Adapter 重构为统一 `@step-workspace/harness`，新增 OpenCode HTTP/SSE Harness。
- 模型目录、会话级模型选择/切换/继承，以及运行中派生子会话的进展快照。
- 异步运行、重启恢复、旧数据迁移和 Web base path 支持。
- 对应契约、Web UI、文档和回归测试。

合并后再次执行 `corepack pnpm check`，类型检查、115 个测试和全部构建通过。

## 7. 关键变更文件

- `packages/opencode-plugin/src/index.ts`：Server RPC 注册、权威消息历史读取、事件订阅。
- `packages/opencode-plugin/src/rpc-errors.ts`：将运行时失败转换为 OpenCode RPC 声明的错误结构。
- `packages/opencode-plugin/src/rpc-errors.test.ts`：RPC 错误数据回归测试。
- `packages/opencode-plugin/src/rpc.ts`：RPC Schema、状态投影、父子 Session 兼容。
- `packages/opencode-plugin/src/runtime.ts`：Session 树、handoff、归档、重命名、导入、同步、外部会话预览。
- `packages/opencode-plugin/src/gui.tsx`：Desktop 侧栏与实时 Session 树。
- `packages/opencode-plugin/src/gui/session-tree.ts`：树展开与异常数据保护。
- `packages/opencode-plugin/src/runtime.test.ts`：运行时回归测试。
- `packages/opencode-plugin/src/gui/session-tree.test.ts`：Session 树测试。
- `apps/server/src/opencode-routes.ts`：OpenCode BFF、Zod 校验、WebSocket 桥接。
- `apps/server/src/simple-session-runtime.ts`：将 Harness 工具开始/结束事件合并为一条调用记录。
- `apps/web/src/features/inspector/ToolMessage.tsx`：命令参数、输出、退出码和错误的可展开展示。
- `apps/server/src/app.ts`：OpenCode 后端模式与 RPC 错误映射。
- `apps/server/test/opencode-routes.test.ts`：BFF / WebSocket 契约测试。
- `README.md`、`docs/PRD.md`、`docs/SESSION_CANVAS.md`、`docs/IMPLEMENTATION_PLAN.md`：插件模式与 Desktop 使用说明。

全局配置 `~/.config/opencode/opencode.json` 已追加本地插件，保留原有 `opencode-courier` 与其他配置；`workspaceUrl` 指向 `http://127.0.0.1:8788`。

## 8. StepCode 审批与持久化修复

针对“扩展 UI 审批无应答导致会话卡住”和“逐事件全量重写 JSON 导致写入放大”两个问题，完成以下修复：

- `packages/harness/src/stepcode/rpc.ts`：为 `confirm`、`select`、`input`、`editor` 维护待应答对话框；`extension_ui_response` 立即写回 stdin，不等待普通命令 response；未应答对话框超时后发送 `cancelled: true`；`notify` 等 fire-and-forget 方法不创建超时。
- `packages/harness/src/stepcode/harness.ts`：把扩展 UI 请求映射为统一 `approval_requested` / `approval_expired` 事件，并保留命令详情、选项、预填内容和超时时间。
- `apps/server/src/simple-session-runtime.ts`：审批请求持久化为 `tool_approval` 人工输入；允许、拒绝、取消和超时都会应答引擎；重启时遗留的待审批请求标记为过期。
- `apps/server/src/app.ts`：新增 `POST /api/workspaces/:id/approvals/:requestId/answer`，与原有规划人工输入接口分离。
- `apps/web/src/features/approvals/ApprovalPanel.tsx`：Web 与 Desktop 内嵌工作台共用审批卡片，展示命令详情、截止时间、选择项和文本输入；默认操作是明确拒绝或超时拒绝。
- `apps/server/src/repository.ts`：独立 Host 存储切换为 SQLite WAL；事件按条追加，每 100 个事件写一次快照；关闭时刷新最终快照；旧 `workspaces.json` 自动迁移且原文件不再被改写。

回归覆盖：

- RPC 对话框应答、fire-and-forget 忽略和超时取消。
- Harness 审批事件映射与 `extension_ui_response` 字段。
- 审批允许、超时拒绝、API 重复应答冲突、Session 间重复请求 ID 隔离和状态持久化。
- 工具审批不能通过旧的人工输入接口误答。
- SQLite 重启恢复、旧 JSON 迁移、空数据库未完成迁移的恢复以及迁移后原 JSON 保持不变。
- Web 审批卡片与审批 API 客户端。

再次执行 `corepack pnpm check`，类型检查、134 个测试和全部构建通过。

最终冒烟验证：

- 仅重启 `8788` 联调服务，旧 `8787` 服务保持运行，PID 仍为 `386110`。
- 首次启动将 `~/.step-workspace/workspaces.json` 迁移到 SQLite；原 JSON 的 SHA-256 在迁移和重启前后均为 `ab16356666743cd83c3afa4f2a14189c61237aca844d9c89f0c6080aa4ac68f7`。
- `GET /api/workspaces` 返回 200；目标 Workspace 在迁移后和重启后均恢复为 3 个画布节点、37 个事件。
- Web 入口与新构建 `index-B9gsXLQi.js` 均返回 200。
- 修复提交 `64fbdf3` 已推送到 `feat/opencode-workspace-integration`。

## 9. 新建会话引擎选择与 OpenCode 导入续聊

本次补齐独立 Host 的引擎选择与原生会话续聊链路：

- `NewSessionModal` 新增执行引擎选择；根会话可选 StepCode / OpenCode，子会话默认继承父会话引擎。
- `POST /api/workspaces/:id/nodes` 新增可选 `harness` 字段，运行时在创建节点前校验引擎是否已配置。
- 新增 `GET /api/harnesses`；独立 Host 返回已配置引擎，Desktop 插件 BFF 仅返回 OpenCode。
- OpenCode Adapter 新增 `resumeSessionId`：通过 V2 `GET /api/session/:id` 校验并附着已有原生 Session，不再调用创建会话接口；原生 Session 不存在时直接报错，不静默新建替代会话。
- Adapter 的创建、prompt、模型切换、中止、权限回复和 SSE 事件映射全部对齐 OpenCode 2.5.0 的 `/api/session`、`/api/session/{id}/prompt`、`/api/session/{id}/model`、`/api/session/{id}/interrupt`、`/api/session/{id}/permission/{requestID}/reply` 与 `/api/event`。
- 导入 OpenCode 会话时保存 `origin.sessionId` 到 `harnessSessionId`；旧数据缺少该字段时从 `origin` 回退。
- 续聊重新建立 Harness 句柄时，OpenCode 使用原生 Session ID 恢复且不重复注入已保存历史；StepCode 仍按节点历史重建上下文。
- 独立 Host 配置 `OPENCODE_SERVER_URL` 时，历史列表与读取改走 OpenCode V2 API，避免依赖 2.5.0 已变化的私有 SQLite Schema；旧只读 SQLite 快照仅作为 API 不可用时的兼容回退。
- 创建与模型切换请求按 V2 `Model.Ref` 契约发送 `{ providerID, id }`；密码保护的服务可统一配置 `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD`。

回归覆盖：

- 新建根会话指定 OpenCode、子会话继承引擎、切换引擎时不继承另一引擎的模型、未配置引擎返回 HTTP 400。
- OpenCode 恢复已有 Session、缺失 Session 快速失败、恢复后 prompt 仍发送到原 Session。
- 导入 OpenCode 节点保存原生 ID，续聊传入 `resumeSessionId` 且不重放历史。
- 旧 OpenCode 导入数据从 `origin.sessionId` 恢复。
- Desktop 插件 RPC / BFF 接受 `harness: "opencode"`，拒绝 StepCode。
- Web API 客户端与新建会话弹窗回归。
- 使用本机 OpenCode 2.5.0 Service 做真实 Adapter 冒烟：新建 Session、接收 SSE 文本与完成事件、关闭句柄后按同一 Session ID 恢复并继续对话均通过；探针 Session 已删除。
- 使用临时 Workspace 数据文件完成真实导入续聊：V2 API 列出并读取原生历史，导入节点保留原 `sessionId`，续聊后同一 Session 中同时存在种子回复与续聊回复；临时数据和探针 Session 已清理。
- 真实模型切换与中止：Session 从 `opencode/muse-ember-1.1-free` 切换到 `opencode/flint-v1.1-free`，关闭并恢复后仍保持新模型；长任务中止后同一 Session 能立即继续完成后续回合。探针 Session 已删除。
- OpenCode 权限请求默认拒绝；仅显式 `OPENCODE_PERMISSION_MODE=allow` 时自动允许，Desktop 插件模式仍使用原生权限确认。

再次执行 `corepack pnpm check`，类型检查、154 个测试和全部构建通过。
