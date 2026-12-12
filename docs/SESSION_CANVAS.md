# Step Workspace 会话树画布

| 项目 | 内容 |
| --- | --- |
| 状态 | 当前默认产品方向 |
| 更新日期 | 2026-12-12 |

## 1. 核心模型

Step Workspace 默认产品是一个简单的会话树画布：

- 一个节点就是一个 Session。
- 新建节点就是新开一个 Session。
- 节点可以从父节点衍生，形成会话树。
- 子会话自动 handoff 父节点的任务和结果摘要。
- Agent 可以在回合结束时请求派生独立子会话。
- 不自动生成 Workflow，不维护复杂任务依赖。

一个节点由一个执行引擎（Harness）驱动：`CanvasNode.harness` 取 `stepcode` 或 `opencode`，新节点默认取部署配置的引擎。Inspector 顶部显示「执行引擎」徽标。旧数据在加载时自动补全 `harness`，无需手动处理。

## 2. 用户操作

1. 创建 Workspace，指定项目根目录。
2. 点击“新建会话”，输入提示词。
3. Session 直接执行，节点显示运行状态和结果。
4. 需要继续时，点击节点并选择“新建子会话”。
5. 子会话自动携带父节点上下文。
6. Agent 也可以主动返回 `childSessions`，Host 自动创建子节点。
7. 不再需要展示的会话可在 Inspector 中“归档”：节点及其整棵子树从画布隐藏，数据保留（`CanvasNode.archivedAt`，事件 `canvas.node_archived` / `canvas.node_restored`，接口 `POST /api/workspaces/:id/nodes/:nodeId/archive {archived}`）。
   - 子树内有运行中的会话时不能归档，需先停止或等待结束。
   - 已归档会话（含其子树）不能继续对话或派生子会话；恢复归档的那个节点即整棵子树回到画布。
   - 顶栏「已归档 · N」可切换在画布上以虚线弱化样式显示已归档会话。
8. 顶栏或空画布点击「导入外部会话」，从 Claude Code / OpenCode 读取当前 Workspace 目录下的历史会话，勾选后导入为已完成节点（详见第 6 节）。
9. 会话标题可在 Inspector 中修改：点击标题旁的 ✎ 或双击标题，Enter 保存，Esc 取消。手动标题会标记为 `titleSource = "user"`，不会被 Agent 自动标题覆盖。接口 `PATCH /api/workspaces/:id/nodes/:nodeId/title {title}`，事件 `canvas.node_renamed`。

## 3. Handoff 上下文

子会话收到：

```text
Parent task: 父节点提示词
Parent result: 父节点结果摘要
```

不默认共享完整 transcript，只共享任务与结果摘要，控制上下文成本。

## 4. Agent 自动派生

Session Agent 返回：

```json
{
  "title": "简短会话标题",
  "summary": "本节点结果",
  "childSessions": [
    { "prompt": "独立的子任务" }
  ]
}
```

Host 校验数量限制后自动创建子节点并执行。

### 自动标题规则

- 新建节点初始标题取提示词首行（`titleSource = "prompt"`）。
- 节点首个回合完成后，如果 Agent 返回非空 `title` 且标题仍来自提示词，Host 用该标题替换并标记 `titleSource = "agent"`。
- 用户手动改名后 `titleSource = "user"`，后续 Agent 标题不会覆盖。
- 导入会话保留来源标题（`titleSource = "import"`），不会被自动标题覆盖；用户仍可手动改名。
- 标题最长 80 字符，连续空白合并为单个空格。

## 5. 节点内对话

每个节点保存完整对话历史，包括 user、assistant 和 tool 消息。节点完成后 Session 保持活跃，用户可以在 Inspector 中继续发送消息，沿原会话上下文继续交流。

Workspace、节点和事件持久化到 `~/.step-workspace/workspaces.sqlite`（SQLite WAL），后端重启后自动恢复。事件按条追加，每 100 个事件写一次紧凑快照；首次启动会把旧的 `workspaces.json` 自动迁移到 SQLite，并保留原 JSON 作为备份。引擎侧会话不跨重启保活：每次运行（含追问）都基于节点历史新建会话，`harnessSessionId` 只记录最近一次的引擎会话 ID。追问沿用节点自身的引擎，子会话继承父节点的引擎。

### StepCode 审批

StepCode 的 `confirm`、`select`、`input`、`editor` 对话框会转换为 Workspace 的 `tool_approval` 人工输入，并在 Web 与 Desktop 内嵌工作台中显示审批卡片。用户明确允许、拒绝、选择或提交文本后，Host 通过 `extension_ui_response` 应答引擎；超时、取消或停止会话默认拒绝。超时时间由 `WORKSPACE_APPROVAL_TIMEOUT_MS` 控制，默认 5 分钟。OpenCode 模式仍使用 OpenCode 原生权限确认。

## 6. 导入外部会话

支持把已有的 Claude Code / OpenCode 会话导入当前 Workspace，作为画布节点继续使用。

- **入口**：顶栏「导入外部会话」，或空画布上的同名按钮。
- **范围**：只读取当前 Workspace `rootPath` 完全相同目录下的会话，不做父目录/子目录匹配。
- **数据源（只读）**：
  - Claude Code：`~/.claude/projects/<编码后的 rootPath>/<sessionId>.jsonl`。
  - OpenCode：`~/.local/share/opencode/opencode.db`（`session.directory = rootPath` 且未归档）。
- **节点形态**：导入后节点 `status = "completed"`，`harnessSessionId = null`，`harness` 按来源推断（OpenCode 会话为 `opencode`，其余为 `stepcode`），带 `origin: { provider, sessionId, cwd }`；画布节点和 Inspector 显示来源标记。
- **消息**：保留 user / assistant 文本和 tool 调用记录；Claude Code 只沿当前活跃分支（`last-prompt.leafUuid` 向上回溯 `parentUuid`）导入，跳过 sidechain、meta 和 thinking。标题优先使用来源会话标题，缺失或为默认值时取首条用户消息；摘要取最后一条 assistant 文本。导入标题标记为 `titleSource = "import"`，不会被 Agent 自动标题覆盖，但用户可在 Inspector 中手动改名。
- **继续对话**：导入节点没有活跃引擎进程，用户发送新消息时按普通节点历史重建会话上下文（`buildFollowUpPrompt`），不重放历史工具调用。
- **去重与上限**：同一 `provider + sessionId` 已导入时跳过并返回 `skipped`；单次最多导入 50 个会话，Workspace 节点数受 `maxNodesPerWorkspace`（默认 50）限制。
- **接口**：
  - `GET /api/workspaces/:id/external-sessions?provider=claude-code|opencode`
  - `POST /api/workspaces/:id/import`，body `{ sessions: [{ provider, id }] }`

外部存储只读，不会修改 `~/.claude` 或 `opencode.db`。

## 7. OpenCode V2 插件与 Desktop

OpenCode 插件模式复用同一套会话树模型，但状态来源与入口有所不同：

- **权威状态**：OpenCode Session 及其消息历史；插件只保存 Workspace 元数据、画布位置、归档和事件历史。
- **RPC**：插件注册 `step-workspace.*` 方法和 `updated` 事件，Web/Desktop 共用契约。
- **Web**：Fastify BFF 在服务端完成 OpenCode 服务发现与 Basic Auth，浏览器不接触凭据。
- **Desktop**：GUI Plugin 在 Session 侧栏展示 Workspace、完整 Session 树、状态与摘要；点击节点打开原生 Session，也可内嵌完整 Web 工作台。
- **权限**：工具执行与高风险操作继续使用 OpenCode 原生权限确认。
- **存储边界**：不直接读取或修改 `opencode.db`；消息历史统一通过 `client.message.list({ sessionID })` 获取。

启动与配置命令见 [README](../README.md#opencode-v2-插件模式)。

## 8. 旧 Workflow 代码

原 Workflow、Plan、Task Graph 代码保留用于历史兼容和实验，但不再是默认 UI 和默认运行路径。
