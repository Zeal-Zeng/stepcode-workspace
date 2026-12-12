# Step Workspace

[中文](README.md) | [English](README.en.md)

Step Workspace is an Agent-native session canvas decoupled from StepCode.

Each node is a Session. You can create a root session or manually or automatically derive child sessions from any session; child sessions automatically receive a handoff of key context from their parent.

## Why Step Workspace

**Complex tasks place heavy pressure on a single Agent's context.** As conversations, tool output, and intermediate results accumulate, important constraints are easily buried. The Agent is more likely to forget goals, repeat exploration, and amplify mistakes, which noticeably reduces overall quality.

Step Workspace uses a session tree to automatically break complex tasks into focused subtasks:

- **Automatic task decomposition**: when the main Agent identifies independent work, it derives child sessions directly instead of requiring the user to build a task graph.
- **Bounded context**: each child session receives only the context and parent-progress snapshot needed for its task, avoiding unlimited history growth.
- **Smoother execution**: subtasks advance independently and return their results, while the main Agent focuses on decisions, integration, and acceptance.
- **Preserved progress**: parent and child sessions stay connected through handoff summaries, reducing redundancy without losing critical context.
- **Human control when needed**: inspect, stop, archive, follow up, or manually derive sessions directly on the canvas.

The product no longer builds a Workflow by default or makes users wait for a complex task graph. The Agent decomposes complex work on demand during execution.

## Product Boundaries

- **StepCode / OpenCode**: Agent execution engines responsible for model calls, sessions, tools, permissions, and session persistence.
- **Step Workspace**: Workspace Host responsible for the session tree, context orchestration, canvas positions, archiving, tags, and real-time status projection.
- **Main Agent**: the control session for planning, dispatch, monitoring, replanning, and acceptance. Orchestrators such as Courier still handle multi-Agent scheduling.
- **OpenCode V2 Plugin**: exposes Workspace capabilities through Plugin RPC. The Desktop sidebar and Web canvas share the same plugin state.

## Documentation

### Product and Architecture

- [Current product direction: session-tree canvas](docs/SESSION_CANVAS.md)
- [Full PRD, including the historical Workflow design](docs/PRD.md)
- [Technical design](docs/TECHNICAL_DESIGN.md)
- [Protocol design](docs/PROTOCOLS.md)
- [Data model](docs/DATA_MODEL.md)
- [Workspace runtime](docs/WORKSPACE_RUNTIME.md)
- [Frontend technical design](docs/FRONTEND.md)
- [Deployment and operations](docs/DEPLOYMENT.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md)
- [Verification record](docs/VERIFICATION.md)
- [Agent project guide](AGENTS.md)

### Architecture Decision Records

- [ADR-001: Decoupled Workspace Host](docs/adr/ADR-001-decoupled-workspace-host.md)
- [ADR-002: RPC First](docs/adr/ADR-002-rpc-first.md)
- [ADR-003: Host-owned Fan-out](docs/adr/ADR-003-host-owned-fanout.md)
- [ADR-004: Event Log + Snapshot](docs/adr/ADR-004-event-log-with-snapshots.md)
- [ADR-005: Explicit Context and Artifacts](docs/adr/ADR-005-explicit-context-and-artifacts.md)
- [ADR-006: Main Agent and Host Responsibilities](docs/adr/ADR-006-main-agent-control-plane.md)

## Run the Initial Version

Requires Node.js `>=22.19.0` and pnpm `9.15.9`.

```bash
corepack pnpm install --ignore-scripts
corepack pnpm dev
```

- Web canvas: http://localhost:5173
- Workspace API: http://localhost:8787
- WebSocket: `ws://localhost:8787/ws`

By default, new nodes run real StepCode sessions directly from the prompt without passing through a Planner or Workflow. Child nodes inherit parent context automatically, and the Agent can request child nodes through structured results.

Make sure `step` is installed and authenticated before running. Optional environment variables:

```bash
STEPCODE_BINARY=/path/to/step
WORKSPACE_RUN_TIMEOUT_MS=1800000  # Idle timeout; defaults to 30 minutes; 0 disables it
WORKSPACE_AGENT_MODE=simulated     # Legacy Workflow simulator, for tests only
```

When `STEPCODE_BINARY` is not set, the API first searches `PATH` for `step`, then falls back to `~/.stepcode/bin/step`.

Default flow: create a Workspace → create a session → inspect the result → create child sessions as needed.

New sessions can run on StepCode or OpenCode, and child sessions inherit the parent engine unless overridden. Standalone Host imports OpenCode history through the V2 API and resumes the same native Session instead of creating a replacement or replaying saved history.

## OpenCode V2 Plugin Mode

This mode integrates Step Workspace directly into OpenCode 2.5.0. OpenCode Sessions are the source of truth for conversation and execution state. The plugin stores only Workspace metadata, canvas positions, archives, and event history. Web and Desktop share the same plugin RPC, do not read `opencode.db` directly, and do not reimplement the Agent loop.

### Start

```bash
corepack pnpm install --ignore-scripts
corepack pnpm build

# Use 8788 if port 8787 is occupied by an older service; otherwise PORT can be omitted.
PORT=8788 WORKSPACE_BACKEND=opencode corepack pnpm --filter @step-workspace/server start
```

- Web canvas: http://127.0.0.1:8788
- Workspace BFF: `http://127.0.0.1:8788/api/*`
- WebSocket: `ws://127.0.0.1:8788/ws`
- OpenCode Plugin RPC: `step-workspace.*`

Append the local plugin to the `plugins` array in `~/.config/opencode/opencode.json`, preserving existing plugins and credentials:

```json
{
  "package": "/home/developer/step-workspace/packages/opencode-plugin",
  "options": {
    "workspaceUrl": "http://127.0.0.1:8788"
  }
}
```

OpenCode hot-reloads the plugin after the configuration is saved. GUI bundle changes also reload the Desktop plugin automatically. Run `/reload` in OpenCode after larger server-side changes; a service restart is not required.

### Desktop Entry

- Run **Open Step Workspace** from the command palette.
- Open **Step Workspace** from the **+** sidebar menu of any Session.
- The sidebar shows Workspaces for the current project, the complete Session tree, running status, and message summaries. Click a node to open its native OpenCode Session.
- The sidebar can embed the full Web workspace or open it in the system browser.

Plugin mode uses native OpenCode permission confirmation. The BFF holds service discovery and Basic Auth information; browsers access only the local BFF. Workspace plugin state is stored in OpenCode Plugin Storage, and native Session history is read through `client.message.list({ sessionID })`.

In standalone Host mode, StepCode `confirm`, `select`, `input`, and `editor` dialogs appear as approval cards in both Web and the embedded Desktop workspace. An answer is sent back to the engine only after an explicit user action. Timeout, cancellation, or stopping the session denies the request by default; high-risk operations are never allowed automatically. `WORKSPACE_APPROVAL_TIMEOUT_MS` controls the timeout and defaults to 5 minutes. Desktop plugin mode keeps native OpenCode permission confirmation; standalone Host denies OpenCode permission requests by default and only auto-allows them when `OPENCODE_PERMISSION_MODE=allow` is set explicitly.

Session titles: click the ✎ button next to the title in the Inspector, or double-click the title, to rename it manually. Enter saves and Esc cancels. After the first turn of a new session completes, the `title` returned by the Agent replaces the default prompt-derived title. Manual renames take precedence, and imported sessions keep their source titles.

In standalone Host mode, Workspaces, session nodes, and events are persisted to:

```text
~/.step-workspace/workspaces.sqlite
```

The store uses SQLite WAL: each event appends one record, and a compact snapshot is written every 100 events instead of rewriting the full JSON document per event. On first launch, an existing `workspaces.json` is migrated automatically and retained as a backup. State is restored after a backend restart. StepCode subprocesses themselves do not survive restarts; continuing a conversation after recovery creates a new session from the node history. OpenCode plugin mode uses OpenCode Plugin Storage instead, and native Sessions are persisted by OpenCode.

Common commands:

```bash
corepack pnpm check        # Typecheck, test, and build
corepack pnpm typecheck    # Typecheck the whole repository
corepack pnpm test         # Run all tests
corepack pnpm build        # Build the whole repository
```

## Logs and Troubleshooting

Foreground startup prints logs directly. To write logs to disk, use:

```bash
corepack pnpm --filter @step-workspace/server dev:logged
corepack pnpm --filter @step-workspace/web dev:logged
```

Log files:

- Backend: `.tmp/server.log`
- Frontend: `.tmp/web.log`

Workspace domain events can also be queried directly:

```bash
curl http://localhost:8787/api/workspaces/<workspace-id>/events?after=0
```

If a task appears unresponsive after submission, first check whether the Workspace entered `failed`, then inspect `app.log.error` in `.tmp/server.log`.

## Interactive Demo

Open [demo/index.html](demo/index.html) to try it. The file is self-contained and requires neither dependency installation nor a running service.

The demo simulates:

1. A Main Agent generating a task graph from a data warehouse goal.
2. ODS and DWD tasks executing automatically according to dependencies.
3. DWD detecting duplicate primary keys, after which the Main Agent creates an independent Issue / Fix Branch.
4. The Main Agent requesting human confirmation of data semantics.
5. The user answering, generating Plan v2, rerunning affected tasks, and completing delivery.

Controls:

- Click a node to inspect Context, Session, Artifact, and Activity.
- Click **Run Demo** to start the full timeline.
- Pause, resume, or reset during execution.
- Choose the recommended option or provide a custom option in the human-decision dialog.
- Use the filter in the lower-left corner and the zoom buttons in the upper-right corner to inspect the task graph.

The demo uses local simulated data only and does not connect to real StepCode, models, accounts, or user sessions.

## Current Status

A runnable MVP is implemented:

- `packages/contracts`: shared domain types, events, and API contracts.
- `packages/harness`: execution-engine adapter layer. StepCode uses RPC/JSONL; OpenCode uses HTTP + SSE; upper layers consume normalized events.
- `packages/opencode-plugin`: OpenCode V2 Server/GUI/RPC plugin, Workspace Storage, session-tree runtime, Desktop sidebar, and embedded view.
- `apps/server`: Fastify REST/WebSocket BFF, Workspace repository, session-tree runtime, parent-child Session handoff, and automatic Agent-derived sessions.
- `apps/web`: React + React Flow session canvas, root/child session creation, node Inspector, tool-call details, approval cards, and real-time event synchronization.
- StepCode approvals: `extension_ui_request/response` bridging, Web/Desktop answers, and deny-by-default timeout handling.
- Standalone Host persistence: SQLite WAL incremental event writes, periodic snapshots, and automatic legacy JSON migration.
- Engine selection: `WORKSPACE_HARNESS=stepcode|opencode` (defaults to `stepcode`). OpenCode also accepts `OPENCODE_SERVER_URL`, optional `OPENCODE_MODEL`, and `OPENCODE_PERMISSION_MODE=allow|deny` (defaults to `deny`). Password-protected servers can use `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD`.
- OpenCode plugin mode: `WORKSPACE_BACKEND=opencode`, accessing native Sessions through `step-workspace.*` RPC.
- Automatic and manual session-tree derivation is covered by regression tests.
- Session titles support manual renaming and Agent-generated summaries; manual titles are never overwritten.
- Real OpenCode RPC, message history, event replay, BFF, WebSocket, and Web canvas integration has been verified.
- The Desktop sidebar supports Workspace selection, a Session tree, real-time status, native Session navigation, and embedded Web workspaces.

Current limitations:

- Standalone Host mode uses local SQLite; plugin mode uses OpenCode Plugin Storage.
- Native Sessions are persisted by OpenCode; the plugin does not read or write `opencode.db` directly.
- Real Agents use local OpenCode / StepCode credentials and consume model tokens.
- Plugin mode does not yet support importing Claude Code sessions; standalone Host mode still supports both sources.
- PostgreSQL, full budget scheduling, and multi-user collaboration are not implemented yet.
- The Web build has an approximately 515 kB main-chunk warning, which does not affect runtime.
