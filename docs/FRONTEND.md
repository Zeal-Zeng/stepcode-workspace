# Step Workspace 前端技术方案

| 项目 | 内容 |
| --- | --- |
| 状态 | v0.2（Session Canvas 已实现） |
| 更新日期 | 2026-12-01 |
| 技术栈 | React 19 + TypeScript + Vite + React Flow（@xyflow/react） |
| 产品依据 | `docs/PRD.md` |

## 1. 前端职责

- 展示 Workspace 列表与选中 Workspace 的会话树：一个画布节点 = 一个 StepCode Session。
- 新建根会话、从任意节点派生子会话、在节点内继续对话、停止运行中的会话。
- 展示会话对话、工具调用、失败原因、继承的 handoff 上下文与子会话。
- 画布是 Session 状态的投影，前端不维护独立状态机，不推断完成状态。
- 默认路径不展示 Workflow / 任务图 / 计划；旧 Workflow 前端已删除，服务端兼容代码不受影响。

## 2. 目录结构

```text
apps/web/src/
  app/App.tsx                       应用壳：顶栏、Rail、画布、Inspector、Modal、Toast
  api/client.ts                     REST 客户端（listWorkspaces/createWorkspace/getWorkspace/
                                    createNode/stopNode/setNodeArchived/sendNodeMessage/getEvents）
  state/workspace.ts                useWorkspace：快照加载、WebSocket、补洞、变更操作
  state/events.ts                   事件合并/去重、节点快照提取与 upsert、事件描述
  shared/labels.ts                  状态/连接文案、isActive、时间格式化
  shared/Modal.tsx                  Modal 外壳（Esc 关闭、⌘/Ctrl+Enter 提交、点背景关闭）
  shared/parseMarkdown.ts           无依赖 Markdown 解析器（输出 AST，不透传 HTML）
  shared/Markdown.tsx               将 AST 渲染为 React 元素
  features/canvas/                  SessionCanvas + sessionCanvasModel（树布局）
  features/inspector/               SessionInspector（对话、工具折叠、子会话、输入框）
  features/session/NewSessionModal  新建根会话 / 派生子会话
  features/workspace/               Workspace Rail 与创建 Modal
  styles.css                        浅色主题与设计 token
```

## 3. 状态同步

- 选中 Workspace 时：`GET /api/workspaces/:id` 取快照，`GET /api/workspaces/:id/events?afterSequence=0` 取历史事件。
- WebSocket `/ws` 推送 `WorkspaceEvent`：
  - `canvas.node_*` 事件的 payload 是完整 `CanvasNode` 快照，前端直接 upsert，不再整体重拉。
  - 旧于本地 `updatedAt` 的快照被忽略，避免乱序覆盖。
  - 其他事件触发 300ms 防抖的快照重拉。
- 事件按 `id` 去重、按 `sequence` 排序，仅保留最近 200 条。
- 检测到 sequence 跳号或重连成功时，通过 `afterSequence` 补洞。
- 断线指数退避重连（上限 15s），顶栏显示连接状态。
- 变更操作（新建/停止/归档/恢复/发送）串行执行，返回的节点快照立即 upsert；失败以 Toast 展示。

## 4. 画布

- 横向整齐树布局：深度决定列，叶子按创建时间自上而下排列，父节点在子节点中线居中，子树互不重叠。
- 父节点缺失的节点作为根节点展示，不丢弃。
- 节点卡片：状态、相对时间、标题、摘要或错误预览、对话轮数、子会话数；悬停显示「＋ 子会话」（运行中禁用）。
- 运行中子会话的边带动画并着色。
- 节点数增加时自动 fitView；空画布显示「新建会话」入口。
- 归档：`archivedIds` 计算已归档节点及其全部后代，默认从画布过滤；顶栏「已归档 · N」切换后以虚线弱化卡片原位显示（不可派生子会话）。全部归档时空状态提供「显示已归档」。顶栏会话数只计未归档会话。
- 点击节点打开 Inspector；点击空白处或按 Esc 关闭。

## 5. Inspector

- 头部：状态、标题、父会话跳转、「＋ 子会话」、运行中时显示「停止」、「归档」（运行中禁用）。
- 已归档（自身或上级）时显示提示条与「恢复」/「恢复上级」，并禁用子会话与输入框。
- 失败时展示 `node.error`。
- 对话：用户/Agent 气泡；连续工具消息合并成一行可展开摘要（如 `search_web ×20`）；空白 Agent 消息不显示。
- 气泡内容按 Markdown 渲染：标题、粗体/斜体/删除线、行内代码与代码块、有序/无序（嵌套）列表、引用、GFM 表格、分隔线、链接与裸 URL 自动链接。原始 HTML 不解析；链接只允许 `http/https/mailto`，在新标签页打开。
- 继承的上下文（`handoffSummary`）默认折叠。
- 子会话列表可跳转。
- 输入框：Enter 发送，Shift+Enter 换行，输入法组合输入期间不发送；会话运行中禁用。
- 左边缘可拖动调整宽度（最小 320px，最大为视口宽度减 480px），宽度写入 `localStorage` 的 `step-workspace.inspector-width` 并在刷新后恢复；双击恢复默认 420px；聚焦后用 ←/→ 每次调 20px，按住 Shift 每次 80px。
- 宽度 ≤1050px 时 Inspector 变为右侧抽屉并带遮罩。

## 6. 设计系统

- 默认浅色主题（`color-scheme: light`），颜色只通过 `styles.css` 中的 CSS 变量定义；画布点阵与 MiniMap 也使用变量。
- 状态色：启动中琥珀、运行中蓝、完成绿、失败红、停止灰。每个状态同时显示文字，不只靠颜色。
- 主色为靛蓝 `--accent`，用于主按钮、选中态和焦点环。
- 支持 `prefers-reduced-motion`，所有交互元素都有 `:focus-visible` 样式。
- 响应式断点：1050px（Inspector 变为抽屉）、720px（Rail 收窄）。

## 7. 可访问性

- Modal 使用 `role="dialog"` 和 `aria-modal`，支持 Esc 关闭和自动聚焦。
- 节点带 `ariaLabel`（标题 + 状态）。
- 节点数、运行数和连接状态通过 `aria-live` 区域播报。

## 8. 测试

- `state/events.test.ts`：事件合并、去重、补洞，节点快照校验、upsert 与乱序忽略，事件描述。
- `features/canvas/sessionCanvasModel.test.ts`：树布局居中、子树不重叠、孤儿节点、边动画与选中态；归档子树隐藏与环路终止。
- `shared/parseMarkdown.test.ts`：代码块原样保留、未闭合代码块、列表嵌套与续行、表格对齐、危险链接不生成、裸 URL 不吞尾部标点、强调嵌套。
- `api/client.test.ts`：REST 路径与错误映射。
- 运行：在仓库根目录执行 `pnpm check`（typecheck + test + build）。

## 9. Demo

`demo/index.html` 仍是自包含的离线原型，与本应用相互独立。
