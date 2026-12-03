# Web 画布与静态 Demo 分析

分析范围：`apps/web`、`apps/server/src/app.ts`、`apps/server/src/runtime.ts`、`apps/server/src/simulated-agent-runner.ts`、`demo/index.html`，以 `docs/PRD.md` 和根目录 `AGENTS.md` 为契约依据。本次仅做只读分析与浏览器验证，未修改产品源码。

## 前端结构

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 应用编排 | `apps/web/src/app/App.tsx` | 组合 `useWorkspace`、Workspace 导航、画布、Inspector、Session 面板、人工输入弹窗；持有选中节点、Inspector 开闭、过滤、创建与重置确认等本地 UI 状态。 |
| Workspace 状态 | `apps/web/src/state/workspace.ts` | REST 快照、事件历史、WebSocket 生命周期、重连与补洞、用户意图提交。 |
| 事件归一化 | `apps/web/src/state/events.ts` | 按事件 ID 去重、按 sequence 排序、过滤旧 Plan 事件、支持补洞。 |
| REST 客户端 | `apps/web/src/api/client.ts` | 封装 Workspace CRUD 子集、goal/run/pause/resume/reset、人工回答、事件历史；将服务端 `{code,message}` 转成 `ApiRequestError`。 |
| 画布 | `features/canvas/TaskCanvas.tsx`、`model.ts`、`nodes.tsx`、`edges.tsx` | React Flow 受控渲染、自动分层布局、自定义节点和边。 |
| Inspector | `features/inspector/Inspector.tsx` | 六个页签展示任务执行、上下文、Session、产物、Issue 与事件。 |
| Session | `features/session/SessionPanel.tsx` | 展示 Session 列表、模型、状态和最新 Session 事件。 |
| 人工输入 | `features/human-input/HumanInputModal.tsx` | 展示问题、影响、推荐选项和补充说明，提交结构化回答。 |
| 目标与创建 | `features/goal/GoalBrief.tsx`、`features/workspace/CreateWorkspaceModal.tsx` | Goal Brief 与 Workspace 创建表单。 |

技术栈为 React 19、TypeScript、Vite 8、`@xyflow/react` 13；没有 TanStack Query，服务端状态由自定义 Hook 管理。Vite 将 `/api` 与 `/ws` 代理到 `localhost:8787`。

## 状态与实时同步

### 快照加载

1. `useWorkspace` 挂载后调用 `GET /api/workspaces`，按“显式偏好 ID → 当前选中 ID → 首个 Workspace”确定选中项。
2. 选中项变化时清空旧 `view`、事件状态与 sequence，再调用 `GET /api/workspaces/:id` 获取 `WorkspaceView`。
3. `updateView` 同步维护 `viewRef`，避免异步回调读取过期 React state；同时用快照的 `lastEventSequence` 推进本地 sequence，并更新左侧 Workspace 卡片状态。
4. 快照成功后调用 `GET /api/workspaces/:id/events?after=0` 加载事件历史。历史请求失败时保留可用快照，不阻塞主界面。
5. 每个有效 WebSocket 事件除合并事件外，还会静默刷新 REST 快照，使任务图、Inspector、Session 与事件流最终一致。

### 事件历史与补洞

- `mergeEvents` 以事件 ID 去重，按 `sequence` 升序排列；普通模式丢弃 `sequence <= current.lastSequence` 的旧事件。
- `allowBackfill=true` 允许较晚到达的历史事件插入已有序列；`lastSequence` 取当前值和已合并事件最大值，避免补洞时回退游标。
- 带 `planVersionId` 且与当前 Plan 不一致的事件会被过滤，防止旧计划事件污染当前视图。
- WebSocket 消息支持裸 `WorkspaceEvent` 和 `{event: WorkspaceEvent}` 两种包装；其他 Workspace 的事件直接忽略。
- 当收到 `event.sequence > sequenceRef.current + 1` 的事件时，立即以当前 sequence 请求历史补洞；连接建立时也总是补洞一次，覆盖“断线期间事件已由历史接口追上”的情况。
- `findSequenceGaps` 可检测相邻事件缺口，但当前 Hook 没有调用它；实际补洞依赖 sequence 跳变检测和连接建立时的全量增量拉取。
- 服务端 `/ws` 广播所有 Workspace 事件，客户端按 `workspaceId` 过滤；事件历史接口使用 `after` 排他游标。

### 断线重连

- URL 根据页面协议生成 `ws://` 或 `wss://`，路径固定为 `/ws`。
- `onopen` 将尝试次数归零、状态设为 `live` 并补洞；`onerror` 显示 `reconnecting`；`onclose` 递增尝试次数并按指数退避重连：1、2、4、8 秒，上限 15 秒。
- 切换 Workspace 或卸载时关闭 socket、清理 timer，并通过 `stopped/disposed` 防止旧连接继续更新新 Workspace。
- 重连本身不刷新 Workspace 快照；若断线期间没有新事件且 socket 重连成功，只补事件历史。快照依赖后续事件触发的 quiet refresh 或用户手动刷新，这是一个恢复完整性风险。

### 并发与边界

- `pendingIntent` 阻止重复提交运行、暂停、继续、重置和人工回答。
- `refresh` 只在该 Workspace 仍为选中项时更新视图，降低快速切换时的竞态。
- 事件解析失败只设置 notice，不丢弃当前快照；REST 历史补洞失败则留待下次重连重试。
- 当前未实现 WebSocket 心跳、消息 ACK、重连时的主动快照刷新或补洞失败后的可见错误；服务端事件至少一次投递时，前端以 ID 去重提供幂等性，但没有跨刷新持久化。

## 画布与 Inspector

### React Flow 画布

- `TaskCanvas` 使用受控 `nodes/edges`，禁用节点连线、删除键和边焦点；节点可拖动，但拖动位置不写回服务端，刷新或重渲染会回到布局算法结果。
- `buildCanvas` 以 `parentTaskId` 和 `depends_on/consumes` 依赖计算层级，同层按任务输入顺序分行；Goal 固定第 0 层，Issue/Branch 默认增加一行偏移。
- 节点类型覆盖 Goal、Task、Issue、Branch、Review、Join。节点显示类型、标题、生命周期文本、Session ID、进度条、健康度和产物数量；`ariaLabel` 包含类型、标题与状态。
- 边覆盖 Contains、DependsOn、Consumes、Blocks、Informs、BranchedFrom，统一使用平滑折线和文本标签，并带方向箭头。
- 状态过滤不会删节点或边，只给非匹配节点加 `is-filtered` 降低透明度，保留依赖语义。
- 计划 ID 或任务数量变化后延迟 80ms 调用 `fitView`；提供 MiniMap 和缩放控件。
- 画布是 Main Agent 状态投影：没有手动建任务、连依赖或改状态的编辑路径。

### UI 操作路径

| 操作 | React 前端路径 | 静态 Demo 路径 |
| --- | --- | --- |
| 节点选择 | 点击 React Flow 节点 → `App.selectNode` → 设置 `selectedNodeId`、打开 Inspector | 点击 `.node[data-id]` → `selectTask` → 更新选中样式并渲染 Inspector |
| Inspector 开闭 | 工具栏 `Inspector` 按钮或移动端遮罩；选中节点自动打开 | Inspector 始终显示；点击节点切换内容 |
| Issue / Branch | Main Agent 上报 → 服务端 `issue.created` / `branch.created` 与快照 → 画布/Inspector 更新；前端没有手动创建按钮 | 运行到 DWD 阶段自动显示 Issue 与 Fix Branch |
| Plan Version | 顶栏、画布标题、Inspector 徽标读取 `view.plan.version` | 初始 v1；人工回答后 `answerHuman` 设为 v2，并更新标题 |
| 运行 | 顶栏“运行/重新运行/重试”或 Goal Brief 提交后自动 run | `运行 Demo` → `runDemo` |
| 暂停 / 继续 | 顶栏按钮 → REST pause/resume；继续仅在 `paused` 可用 | `暂停` 按钮切换 `state.paused`；人工等待时重新打开弹窗 |
| 重置 | 顶栏“重置”→ `alertdialog` 二次确认 → REST reset → 清空本地事件 | `重置` 立即调用 `resetDemo`，无二次确认 |
| Session 选择 | Session 面板条目 → 选中其 `taskId` 并打开 Inspector | Session 条目 → `selectTask` |
| 人工输入 | 待处理事件条/Inspector 提示 → 自动弹窗 → 回答 | 自动弹窗；稍后处理后由“继续 Demo”重新打开 |

### Inspector 与 Session 面板

- Inspector 六页签：概览（进度、Session、风险、Waiting、验收、待处理人工请求）、上下文（Context Packet、Decision）、会话、产物、问题、动态（最近 30 条任务事件倒序）。
- Issue 影响任务以按钮形式展示，可继续跳转选中；产物展示版本、类型、敏感度和 URI。
- Session 面板显示全部 Session，按状态点、任务/Main Agent、模型和状态区分；点击有 `taskId` 的 Session 可定位任务。Main Control Session 没有可跳转任务。
- Session 页只展示模型、状态、sequence 和错误，不展示完整 transcript、工具调用或恢复/取消操作；PRD 的“实时输出、恢复、切换、重试、取消 Session”尚未完整实现。
- 当前模拟后端的 `createIssue` 生成 Issue 对象和事件，但没有生成 `type=issue` 的 TaskNode；因此 React 画布通常只出现 Branch 节点，Issue 主要在 Inspector 中可见。`createDynamicBranch` 当时也不会立即创建新 PlanVersion，与 PRD“显著计划变化生成新版本”存在差距。

## 人工输入

- React 从 `view.humanInputs` 筛选 `pending` 请求，自动展示首个未被本地 dismissed 的请求；底部事件条显示待处理数量，可重新打开。
- 弹窗展示问题、上下文、影响范围、默认行为、截止时间、推荐选项和可选补充说明。默认选中推荐项或首个选项。
- 回答通过 `POST /api/workspaces/:id/human-inputs/:requestId/answer` 提交 `{optionId,text?}`；成功后刷新快照并提示相关任务继续。
- 后端校验选项归属，创建 Decision，更新请求为 answered，更新受影响 Context Packet，执行 `replanAfterHumanInput`，解决关联 Issue，再调用 runner 恢复任务。
- “稍后处理”只更新前端 dismissed 状态，不调用服务端 dismiss/expire；刷新页面后请求会再次出现。
- React 弹窗具备 `role=dialog`、`aria-modal`、焦点进入与恢复、Tab 焦点循环、Escape 关闭。选项使用 `role=radio`，但没有完整方向键单选语义；提交期间 Escape/稍后处理禁用，但焦点循环仍可运行。

## 运行控制

- `canRun` 允许 draft、paused、completed、failed；`canPause` 允许 planning、running、waiting_for_human、reviewing；`canResume` 仅 paused。所有意图共享 pending 禁用态。
- Goal Brief 提交会依次调用 goal 和 run，再刷新快照；Goal 表单将成功标准同时映射到 `successCriteria` 与 `acceptance`，没有独立 nonGoals、预算或自治级别字段（自治级别在创建 Workspace 时选择）。
- 服务端 pause 将 Workspace 设为 paused，并把 running 任务改为 waiting/approval；resume 恢复这些任务，有 pending 人工请求时保持 waiting_for_human。
- 服务端 reset 拒绝 active run，调用 runner reset，再将 Workspace 设回 draft；API 测试确认任务清空。
- React 顶部进度是任务 `progress` 的算术平均值，PRD 建议综合关键路径、验收、阻塞和风险；这是产品契约上的简化。
- 当前没有 Task 级暂停/恢复/取消/重试/Fork/Merge 按钮，也没有 replan 或评论入口；这些 PRD 交互尚未落地。

## 静态 Demo

### 约束符合性

| 约束 | 结论 | 证据 |
| --- | --- | --- |
| 单文件自包含 | 通过 | `demo/index.html` 内联全部 CSS 与 JavaScript；扫描到 1 个 script 标签、0 个外部脚本、0 个外部样式表，文件 49,475 字节。 |
| 离线可用 | 通过 | 通过 `file://` 直接加载成功；浏览器 `performance` 中外部 HTTP(S) 资源数为 0；代码无 `fetch`、`WebSocket`。 |
| 仅内存模拟 | 通过 | 任务、事件、预算、Plan Version、人工回答均由脚本内 `state` 与 `createInitialTasks()` 生成；无 localStorage/sessionStorage、真实凭据、Session 或模型服务访问。 |
| 标明原型 | 通过 | 顶栏显示“Prototype · 本地模拟”，侧栏明确“Demo 不连接真实 StepCode、模型或用户数据”。 |
| 不宣称后端集成 | 通过 | Demo 事件条使用本地模拟状态；没有 StepCode RPC 或后端 API 调用。 |
| HTML 结构 | 小问题 | 文件末尾出现重复的 `</script>`（第 1029–1030 行）；浏览器可运行，但应清理。 |

### 已验证交互

使用本机 Chrome headless 通过 `file://` 加载，执行真实 DOM 点击与等待：

- 初始：6 个可见节点，Workspace 状态“等待启动”，Plan v1，原型标识存在，外部资源 0。
- 节点选择：点击 DWD 节点后 Inspector 标题变为“DWD 订单加工”。
- 运行：ODS 启动并完成，DWD 启动后自动出现 Issue 与 Fix Branch。
- 暂停：运行中点击暂停，状态变为“已暂停”，按钮变为“继续”；等待 1.2 秒后 ODS 仍保持“执行中”，证明计时器暂停有效。
- 继续：再次点击后按钮恢复“暂停”，事件条记录“Main Agent 继续执行当前计划”。
- 人工输入：弹窗自动打开，问题为“需要你确认一个数据口径”；选择第二项并确认后 Plan 立即变为 v2。
- 完成：Plan v2 下 DWD、质量与汇总完成，Workspace 状态“已完成”，按钮变为“重新运行”。
- 重置：恢复 Plan v1、6 个初始节点、等待启动状态，Issue/Branch 重新隐藏。
- 视觉检查：已读取初始与完成态截图，三栏布局、节点层级、Inspector、事件条与运行按钮均正常显示。画布世界为固定 1180×720，较窄视口需要滚动查看右侧节点。

截图：`/tmp/step-demo-initial.png`、`/tmp/step-demo-completed.png`。浏览器自动化脚本：`/tmp/step-demo-check.mjs`。

## 体验与可访问性风险

### React 前端

1. **实时恢复不完整**：重连只补事件，不主动刷新快照；断线期间若快照字段变化但对应事件未到达，UI 可能暂时陈旧。
2. **缺少可见补洞失败状态**：历史请求与补洞失败被静默忽略；用户无法区分“已同步”和“可能缺事件”。
3. **Plan Version 契约差距**：动态 Branch 创建当时不生成新 PlanVersion；Issue 也没有独立画布节点，弱于 PRD 的可审计画布投影。
4. **Inspector 可访问性**：tablist 缺少 `aria-controls`、`id` 关联和方向键切换；抽屉打开时未锁定背景焦点或按 Escape 关闭。
5. **节点状态表达**：已有文本状态和 aria label，但健康度、Waiting reason、人工输入标记主要在 Inspector；React Flow 节点本身未暴露完整阻塞原因。
6. **移动端焦点与导航**：Inspector 遮罩是按钮，但抽屉不是 modal dialog；键盘焦点可能进入被遮挡背景。
7. **性能**：事件数组无限增长，Session 与 Inspector 事件未虚拟化；PRD 的 50 Task/100 Session 目标需要压测，长会话存在渲染压力。
8. **进度口径**：算术平均进度不等于关键路径或验收进度，可能误导。
9. **创建弹窗**：有初始焦点和 aria-modal，但没有 Tab 焦点循环或 Escape 关闭。
10. **已有良好基础**：React 样式提供 `:focus-visible`、`prefers-reduced-motion`、forced-colors 边框和 `aria-live` Workspace 状态播报。

### 静态 Demo

1. 没有 `:focus-visible` 样式、`prefers-reduced-motion` 处理；脉冲与流动边动画持续运行。
2. 人工弹窗没有焦点进入/恢复、焦点循环或 Escape 关闭；选项是普通 div，不具备 radio 语义与键盘操作。
3. Session 条目是可点击 div，不能通过 Tab/Enter 操作。
4. 重置没有二次确认，可能误触丢失当前演示进度。
5. 状态过滤通过 `pointer-events:none` 禁止点击非匹配节点，键盘用户也可能无法理解过滤后的可达性。
6. 次要文字使用较低对比度；小字号信息在移动端可读性不足。
7. 画布固定世界尺寸依赖滚动，缺少 fit-to-view；完成态右侧节点在默认视口中可能需要横向滚动。
8. 重复 `</script>` 应清理；虽然当前 Chrome 容错，但不符合规范 HTML。

## 验证结果

- `pnpm --filter @step-workspace/web test`：4 个测试文件、10 项测试全部通过。
- `pnpm --filter @step-workspace/web typecheck`：通过，无 TypeScript 错误。
- `pnpm --filter @step-workspace/server test`：3 个测试文件、12 项测试全部通过，覆盖 REST 生命周期、事件历史和 WebSocket 广播。
- Demo 浏览器验证：节点选择、运行、暂停、继续、Issue/Branch、人工输入、Plan v1→v2、完成与重置均通过。
- 未运行完整 monorepo build；未验证真实 StepCode runner 的端到端 Web 会话，也未据此声称后端或 StepCode 集成已验证。
