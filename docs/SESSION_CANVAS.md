# Step Workspace 会话树画布

| 项目 | 内容 |
| --- | --- |
| 状态 | 当前默认产品方向 |
| 更新日期 | 2026-12-01 |

## 1. 核心模型

Step Workspace 默认产品是一个简单的会话树画布：

- 一个节点就是一个 Session。
- 新建节点就是新开一个 Session。
- 节点可以从父节点衍生，形成会话树。
- 子会话自动 handoff 父节点的任务和结果摘要。
- Agent 可以在回合结束时请求派生独立子会话。
- 不自动生成 Workflow，不维护复杂任务依赖。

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
  "summary": "本节点结果",
  "childSessions": [
    { "prompt": "独立的子任务" }
  ]
}
```

Host 校验数量限制后自动创建子节点并执行。

## 5. 节点内对话

每个节点保存完整对话历史，包括 user、assistant 和 tool 消息。节点完成后 Session 保持活跃，用户可以在 Inspector 中继续发送消息，沿原会话上下文继续交流。

Workspace、节点和事件持久化到 `~/.step-workspace/workspaces.json`，后端重启后自动恢复。StepCode 子进程不跨重启保活，恢复后继续聊天会基于节点历史重新建立会话。

## 6. 旧 Workflow 代码

原 Workflow、Plan、Task Graph 代码保留用于历史兼容和实验，但不再是默认 UI 和默认运行路径。
