# Step Workspace 部署与运维

| 项目 | 内容 |
| --- | --- |
| 状态 | Current v0.1（含单机远端部署） |
| 更新日期 | 2026-12-03 |
| MVP 部署 | 单机 Node 服务（当前） |
| 生产部署 | Backend + Worker Pool + PostgreSQL + 对象存储 |

## 1. 部署形态

### 1.1 Local Mode

适用于单用户本机：

```text
Browser
  → Workspace Backend
    → SQLite
    → Local Artifact Store
    → StepCode binary
      → 用户现有 ~/.stepcode 配置和凭据
```

特点：

- 安装简单。
- 直接访问本地项目。
- 依赖用户本机 Node/StepCode 环境。
- 不需要远程凭据代理。

### 1.2 Server Mode

适用于团队或远程 Worker：

```text
Browser
  → Workspace API
    → PostgreSQL
    → Object Storage
    → Worker Queue
      → Worker
        → StepCode
        → 项目仓库挂载
        → 最小权限凭据
```

特点：

- 多用户和多 Workspace。
- Worker 可隔离和扩缩容。
- 需要额外安全、网络和存储设计。

## 2. 组件

| 组件 | 说明 |
| --- | --- |
| Web | 静态前端，可由 Nginx/CDN 托管 |
| API | Workspace REST 和 WebSocket |
| Orchestrator | 调度、预算、并发、重规划 |
| Worker | 运行 StepCode Adapter 和 Session 进程 |
| DB | Workspace 领域状态和 Event |
| Artifact Store | 文件、报告、数据集引用 |
| Reverse Proxy | TLS、认证、限流、WebSocket |

## 3. 配置

### 3.1 Workspace Backend

```text
WORKSPACE_ENV=local|server
WORKSPACE_HOST=127.0.0.1
WORKSPACE_PORT=8787
WORKSPACE_DB_URL=sqlite://...
WORKSPACE_ARTIFACT_ROOT=...
WORKSPACE_STEP_BINARY=/path/to/step
WORKSPACE_STEP_ARGS=--mode rpc --include-live-events
WORKSPACE_APPROVAL_TIMEOUT_MS=300000
WORKSPACE_CONTROL_TOKEN=...
WORKSPACE_MAX_CONCURRENCY=4
WORKSPACE_MAX_TASKS=50
WORKSPACE_DEFAULT_AUTONOMY=balanced
WORKSPACE_ALLOWED_ROOTS=...
WORKSPACE_LOG_LEVEL=info
```

Server Mode 增加：

```text
WORKSPACE_DB_URL=postgresql://...
WORKSPACE_OBJECT_STORE=...
WORKSPACE_QUEUE_URL=...
WORKSPACE_WORKER_ID=...
WORKSPACE_CONTROL_MTLS_CERT=...
WORKSPACE_CONTROL_MTLS_KEY=...
```

### 3.2 StepCode Session

Main Session：

```text
step --mode rpc --include-live-events --plan-review-surface \
  -e /path/to/workspace-extension.ts \
  --cwd <workspace-root>
```

Child Session：

```text
step --mode rpc --include-live-events --cwd <workspace-root>
```

Child 环境：

```text
STEPCODE_SUBAGENT_CHILD=1
STEP_DISABLE_WORKFLOW=1
STEP_DISABLE_CRON=1
STEP_DISABLE_GOAL=1
```

二进制要求：必须是支持 `--mode rpc --include-live-events --cwd` 的 StepCode Agent
（本机为 `~/.stepcode/bin/step`）。`~/.local/bin/step` 是另一条产品线的 CLI，
不认识这两个参数，用它启动会立刻退出并表现为
`Session failed: {"reason":"stdout_closed"}`。`step-workspace-api.service` 中
`STEPCODE_BINARY` 必须指向前者；未设置时后端默认解析 `~/.stepcode/bin/step`。

### 3.3 模型选择

可用模型由 `step --list-models` 提供（RPC 没有 `list_models` 命令），后端缓存 60 秒。
列表包含引擎已配置的全部 provider（内置 `step` 以及 `~/.stepcode/models.json` 里的自定义
provider）；每个模型以 `{provider, id}` 表示，UI 按 provider 分组展示：

```text
GET /api/models -> { models: [{ provider, id, contextWindow?, maxTokens?, thinking?, images? }] }
```

- 新建会话：`POST /api/workspaces/:id/nodes` 可带
  `{"model":{"provider":"step","modelId":"step-3.5-flash"}}`；子会话默认继承父会话的
  provider/modelId，显式传入时覆盖。
- 会话启动：provider 与 model 分别以 `--provider <provider> --model <modelId>` 传给
  StepCode 进程；未选择时只用引擎默认。
- 运行中/结束后切换：`POST /api/workspaces/:id/nodes/:nodeId/model`，请求体同上。
  有 live session 时下发 `{"type":"set_model","provider":...,"modelId":...}`（异步生效，
  下一轮 prompt 使用新模型），同时把选择持久化到节点；运行中（`starting`/`running`）
  与已归档节点返回 409，需等本轮结束或先恢复。
- 恢复引擎默认：`DELETE /api/workspaces/:id/nodes/:nodeId/model`。清空节点上的模型并
  关闭 live session，下一轮按引擎默认模型重启进程，历史消息通过节点记录回放。
- 校验：当模型目录可用时，同一 provider 下不存在的 `modelId` 直接返回 400
  `Unknown model ...`；目录不可用或 provider 不在目录中（如非 StepCode 引擎）不阻塞。
- 进程重启后 live session 消失，下一轮会按节点持久化的模型重新拉起进程。
- thinking 等级只能在启动时通过 CLI 参数指定，当前不支持热切换。

## 4. 进程生命周期

### 4.1 启动

1. Backend 连接 DB 并执行迁移。
2. 恢复未完成 Workspace。
3. 注册 Signal handler。
4. 启动 WebSocket hub。
5. Worker 注册并拉取任务。
6. Adapter 按需启动 StepCode。

### 4.2 关闭

1. 停止派发新任务。
2. 取消 Running Session。
3. 等待 owned work 或超时。
4. 关闭 StepCode 进程。
5. 写 Checkpoint。
6. 关闭 WebSocket、DB 和队列连接。

### 4.3 进程注册表

- 记录 PID、Session、Workspace、Owner。
- 防止僵尸进程和孤儿进程。
- Backend 崩溃后由 Worker 清理残留进程。
- 强制终止必须记录原因和退出信号。

## 5. 存储

### 5.1 SQLite

- MVP 单机。
- 开启 WAL。
- 定期备份。
- 不支持多 Backend 并发写。

### 5.2 PostgreSQL

- 生产推荐。
- Event 表按 Workspace 和时间分区。
- Snapshot 表减少重放成本。
- 连接池和事务隔离等级需测试。

### 5.3 Artifact Store

- 本地目录必须验证路径归属。
- 对象存储使用不可变 key：`workspace/artifact/version/hash`。
- 大文件不上 Context Packet。
- 删除使用软删除和保留期。

## 6. 安全

### 6.1 认证

- Local Mode：本机 token 或浏览器 localhost 限制。
- Server Mode：OIDC/Session Cookie 或 API Token。
- WebSocket 使用短期 token。

### 6.2 授权

- Workspace 成员角色：Owner、Reviewer、Viewer、Operator。
- 所有 API 校验 Workspace 权限。
- Worker 只能访问分配的 Workspace。

### 6.3 网络安全

- Server Mode 使用 TLS。
- Worker 与 Backend 使用 mTLS 或签名请求。
- StepCode 控制通道不暴露公网。
- 限制 Workspace Root 和网络出口。

### 6.4 凭据

- Provider 凭据只由 StepCode/Worker 持有。
- Backend 和 Web 不读取密钥。
- 日志脱敏。
- 轮换和撤销通过现有 StepCode 登录机制。

### 6.5 隔离

- 不可信仓库必须在容器/VM 中运行。
- 只挂载必要目录。
- 默认不挂载宿主 `~/.stepcode`。
- 生产和高风险任务使用独立 Worker。

## 7. 可观测性

### 7.1 日志

- JSON 结构化日志。
- 字段：`workspaceId`、`taskId`、`sessionId`、`runId`、`planVersion`。
- stderr 与 RPC stdout 分离。
- 不记录完整 prompt、密钥和敏感 Artifact。

### 7.2 指标

- API 延迟和错误率。
- WebSocket 连接数和 Event 积压。
- Ready 队列长度。
- Session 启动/失败/取消。
- Token 和成本。
- Worker CPU、内存和进程数。

### 7.3 追踪

- Backend 请求 trace。
- Workspace 工具调用 trace。
- StepCode Session run trace。
- Artifact 版本和 Decision 关联。

## 8. 备份与恢复

### 8.1 备份

- Workspace DB。
- Artifact Store。
- Workspace 配置。
- 可选 StepCode Session 和项目仓库。

### 8.2 恢复

1. 恢复 DB 和 Artifact。
2. 启动 Backend。
3. 重建 Snapshot。
4. 检查 Session 进程。
5. 标记失效 Session。
6. 重算 Ready 队列。
7. 通知 Main Agent。

### 8.3 回滚

- 应用版本回滚必须保持 DB schema 向后兼容。
- Adapter 记录 StepCode 版本，必要时固定 Worker 镜像。
- Artifact 和 Event 不随应用回滚删除。

## 9. 升级

1. 备份 DB 和配置。
2. 执行前向兼容迁移。
3. 滚动升级 Backend/Worker。
4. 保持旧 Adapter 直到 Session 结算。
5. 验证 RPC/SDK 契约。
6. 观察错误率和 Event 积压。

## 10. 容量规划

MVP 目标：

- 单 Workspace 50 Task、100 Session、20 并发。
- 单 Backend 10 个活跃 Workspace。
- Event 10 万条/Workspace。
- Artifact 元数据千级。

扩容顺序：

1. Worker 数量。
2. PostgreSQL。
3. 对象存储。
4. Event 分区和归档。
5. WebSocket Hub 分离。

## 11. 故障排查

| 症状 | 检查 |
| --- | --- |
| Session 无法启动 | Step binary、cwd、权限、模型配置 |
| RPC 无事件 | JSONL codec、stdout 是否被诊断污染 |
| Task 一直 Waiting | 依赖、Artifact 版本、Human Input、预算 |
| 动态任务被拒绝 | 重复、成环、预算、风险、Policy |
| 画布不更新 | WebSocket sequence、补洞、Snapshot |
| 进程泄漏 | 注册表、Worker 清理、强制终止 |
| 成本异常 | 预算 Ledger、重试、并发、模型策略 |

## 12. 单机远端部署（当前实现）

2026-12-03 已部署到一台通过 SSH Config 访问的 Linux 主机，远端目录为 `~/step-workspace`。下文用 `<deploy-host>` 表示 `~/.ssh/config` 中的 Host 别名；实际主机名和用户名不写入仓库。

### 12.1 部署步骤

```bash
rsync -az --delete \
  --exclude node_modules --exclude .tmp --exclude 'apps/web/dist' --exclude '.DS_Store' \
  -e "ssh -o BatchMode=yes" \
  ./ <deploy-host>:step-workspace/

ssh <deploy-host>
export PATH="$HOME/.npm-global/bin:$PATH"
cd ~/step-workspace
npm i -g pnpm@9.15.9
pnpm install --ignore-scripts --frozen-lockfile
cd apps/web
./node_modules/.bin/vite build
```

### 12.2 启动

API 默认监听 `0.0.0.0:8787`，但当前无鉴权，因此部署时显式绑定回环地址：

```bash
cd ~/step-workspace
mkdir -p .tmp

nohup bash -lc 'export PATH="$HOME/.npm-global/bin:$PATH"; export HOST=127.0.0.1; cd ~/step-workspace/apps/server && exec ../../node_modules/.bin/tsx src/index.ts' \
  > .tmp/server.log 2>&1 < /dev/null &
echo $! > .tmp/server.pid

nohup bash -lc 'cd ~/step-workspace/apps/web && exec ./node_modules/.bin/vite preview --host 127.0.0.1 --port 4173 --strictPort' \
  > .tmp/web.log 2>&1 < /dev/null &
echo $! > .tmp/web.pid
```

`vite preview` 通过 `apps/web/vite.config.ts` 中的 `preview.proxy` 将 `/api` 和 `/ws` 转发到 `127.0.0.1:8787`，因此浏览器只需访问 Web 端口。

### 12.3 子路径部署（workspace 网关反代）

线上入口是 `https://platform.shaipower.com/kapi/workspace.kubebrain.io/<project>/<workspace>/step-workspace/`：网关把该前缀重写成 `//step-workspace/...` 后转发到容器 `:8000`（nginx → `:4173`）。因此前端必须带基础路径构建，否则 `index.html` 引用根绝对路径 `/assets/...`，网关不认这个地址，页面白屏：

```bash
cd apps/web
export VITE_BASE_PATH=/kapi/workspace.kubebrain.io/<project>/<workspace>/step-workspace/
./node_modules/.bin/vite build
./node_modules/.bin/vite preview --host 127.0.0.1 --port 4173 --strictPort
```

`vite build` 把该值写进 `index.html` 与静态资源 URL，`vite preview` 用同一值决定静态目录前缀，两者必须一致。API 与 WebSocket 地址经 `import.meta.env.BASE_URL` 派生（`apps/web/src/shared/basePath.ts`），业务代码不要写死 `/api`、`/ws`。

### 12.4 访问

当前服务不暴露公网。在本机建立 SSH 隧道：

```bash
ssh -fN -L 14173:127.0.0.1:4173 <deploy-host>
```

然后打开 <http://127.0.0.1:14173>。

验证：

```bash
curl http://127.0.0.1:8787/api/workspaces
curl http://127.0.0.1:4173/api/workspaces
```

### 12.5 停止与日志

```bash
cd ~/step-workspace
kill "$(cat .tmp/server.pid)" "$(cat .tmp/web.pid)"
```

日志位于 `.tmp/server.log` 和 `.tmp/web.log`。Workspace 数据保存在远端 `~/.step-workspace/workspaces.sqlite`（SQLite WAL）；首次启动会自动迁移同目录下的旧 `workspaces.json`，原文件保留作为备份。

### 12.6 StepCode 前置条件

远端 `step` 安装在 `~/.stepcode/bin/step`，但 API 进程的 `PATH` 不一定包含该目录。API 会按以下顺序解析：

1. `STEPCODE_BINARY`；
2. `PATH` 中的 `step`；
3. `~/.stepcode/bin/step`。

如需显式指定，启动 API 时设置：

```bash
STEPCODE_BINARY=/home/developer/.stepcode/bin/step
WORKSPACE_RUN_TIMEOUT_MS=1800000
WORKSPACE_APPROVAL_TIMEOUT_MS=300000
```

`WORKSPACE_RUN_TIMEOUT_MS` 控制 StepCode 多久没有事件就中止，默认 30 分钟；设为 `0` 可关闭该超时。只要 StepCode 还在发消息或工具事件，就不会因为总时长被中止。单条工具命令仍受 StepCode 自身的命令超时限制。

不要将 `~/.stepcode/auth.json`、`step-login.json` 或其他凭据提交到 Git 仓库。

