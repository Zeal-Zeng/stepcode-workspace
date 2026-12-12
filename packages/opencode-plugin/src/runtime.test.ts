import { describe, expect, it } from "vitest";
import {
  canvasNodeSchema,
  workspaceEventSchema,
  workspaceViewSchema,
  type NativeMessage,
  type NativeSession,
  type OpencodeWorkspaceEvent,
  type SessionPort,
} from "./rpc.ts";
import { WorkspaceRuntime, canvasMessages } from "./runtime.ts";
import { WorkspaceStore, type StoragePort } from "./store.ts";

class MemoryStorage implements StoragePort {
  readonly values = new Map<string, unknown>();

  async get(key: string): Promise<unknown> {
    return this.values.get(key);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }

  async scan(options: { prefix: string; limit?: number; after?: string }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }>; next?: string }> {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(options.prefix) && (!options.after || key > options.after))
      .sort();
    const limit = options.limit ?? keys.length;
    const selected = keys.slice(0, limit);
    return {
      entries: selected.map((key) => ({ key, value: this.values.get(key) })),
      ...(keys.length > limit ? { next: selected.at(-1)! } : {}),
    };
  }
}

class FakeSessions implements SessionPort {
  readonly sessions = new Map<string, NativeSession>();
  readonly histories = new Map<string, NativeMessage[]>();
  readonly prompts: Array<{ sessionID: string; text: string; parentID?: string }> = [];
  private sequence = 0;

  async list(input: { directory?: string; limit?: number; cursor?: string }) {
    const data = [...this.sessions.values()]
      .filter((session) => !input.directory || session.location?.directory === input.directory)
      .sort((a, b) => a.id.localeCompare(b.id));
    return { data, cursor: {} };
  }

  async create(input: { title?: string; parentID?: string; location?: { directory: string }; metadata?: Record<string, unknown> }): Promise<NativeSession> {
    const id = `ses_${++this.sequence}`;
    const now = Date.now();
    const session: NativeSession = {
      id,
      ...(input.parentID ? { parentID: input.parentID } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.location ? { location: input.location } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      time: { created: now, updated: now },
    };
    this.sessions.set(id, session);
    return structuredClone(session);
  }

  async get(input: { sessionID: string }): Promise<NativeSession> {
    const session = this.sessions.get(input.sessionID);
    if (!session) throw new Error(`Missing session ${input.sessionID}`);
    return structuredClone(session);
  }

  async messages(input: { sessionID: string }): Promise<readonly NativeMessage[]> {
    return structuredClone(this.histories.get(input.sessionID) ?? []);
  }

  async prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue"; metadata?: Record<string, unknown> }) {
    const session = this.sessions.get(input.sessionID);
    if (!session) throw new Error(`Missing session ${input.sessionID}`);
    this.prompts.push({ sessionID: input.sessionID, text: input.text, ...(session.parentID ? { parentID: session.parentID } : {}) });
    session.time.busy = Date.now();
    session.time.updated = Date.now();
    const history = this.histories.get(input.sessionID) ?? [];
    history.push({ id: `msg_user_${history.length}`, type: "user", text: input.text, time: { created: Date.now() } });
    this.histories.set(input.sessionID, history);
    return {};
  }

  async interrupt(input: { sessionID: string; resume?: boolean }) {
    const session = this.sessions.get(input.sessionID);
    if (!session) throw new Error(`Missing session ${input.sessionID}`);
    delete session.time.busy;
    session.outcome = "interrupted";
    session.time.updated = Date.now();
    return {};
  }

  async update(input: { sessionID: string; title?: string }) {
    const session = this.sessions.get(input.sessionID);
    if (!session) throw new Error(`Missing session ${input.sessionID}`);
    if (input.title) session.title = input.title;
    session.time.updated = Date.now();
    return {};
  }

  seed(session: NativeSession, messages: NativeMessage[] = []): void {
    this.sessions.set(session.id, structuredClone(session));
    this.histories.set(session.id, structuredClone(messages));
  }
}

function setup() {
  const storage = new MemoryStorage();
  const store = new WorkspaceStore(storage);
  const sessions = new FakeSessions();
  const emitted: OpencodeWorkspaceEvent[] = [];
  const runtime = new WorkspaceRuntime(store, sessions, async (_workspaceId, event) => {
    emitted.push(structuredClone(event));
  });
  return { storage, store, sessions, emitted, runtime };
}

describe("OpenCode workspace runtime", () => {
  it("creates, derives, stops, renames, archives and restores real session nodes", async () => {
    const { store, sessions, emitted, runtime } = setup();
    const view = await runtime.createWorkspace({ name: "测试工作区", rootPath: process.cwd() });
    const root = await runtime.createNode({ workspaceId: view.workspace.id, prompt: "分析项目结构", harness: "opencode" });

    expect(root.status).toBe("running");
    expect(sessions.prompts[0]).toMatchObject({ sessionID: root.harnessSessionId, text: "分析项目结构" });
    expect(sessions.prompts[0]?.parentID).toBeUndefined();

    const stopped = await runtime.stopNode({ workspaceId: view.workspace.id, nodeId: root.id });
    expect(stopped.status).toBe("stopped");

    const child = await runtime.createNode({ workspaceId: view.workspace.id, prompt: "检查测试覆盖", parentNodeId: root.id });
    expect(child.parentNodeId).toBe(root.id);
    expect(sessions.prompts[1]?.parentID).toBe(root.harnessSessionId);
    expect(sessions.prompts[1]?.text).toContain("<workspace-handoff");
    expect(sessions.prompts[1]?.text).toContain("检查测试覆盖");

    const renamed = await runtime.renameNode({ workspaceId: view.workspace.id, nodeId: child.id, title: "测试覆盖审查" });
    expect(renamed).toMatchObject({ title: "测试覆盖审查", titleSource: "user" });
    expect((await sessions.get({ sessionID: child.harnessSessionId! })).title).toBe("测试覆盖审查");

    const stoppedChild = await runtime.stopNode({ workspaceId: view.workspace.id, nodeId: child.id });
    expect(stoppedChild.status).toBe("stopped");
    const archived = await runtime.setNodeArchived({ workspaceId: view.workspace.id, nodeId: child.id, archived: true });
    expect(archived.archivedAt).not.toBeNull();
    const restored = await runtime.setNodeArchived({ workspaceId: view.workspace.id, nodeId: child.id, archived: false });
    expect(restored.archivedAt).toBeNull();

    const saved = store.get(view.workspace.id);
    expect(saved.canvasNodes).toHaveLength(2);
    expect(saved.budget.runningSessions).toBe(0);
    expect(emitted.map((event) => event.sequence)).toEqual([...new Set(emitted.map((event) => event.sequence))].sort((a, b) => a - b));
    expect(emitted.map((event) => event.type)).toEqual(expect.arrayContaining([
      "workspace.created",
      "canvas.node_created",
      "canvas.node_started",
      "canvas.node_stopped",
      "canvas.node_renamed",
      "canvas.node_archived",
      "canvas.node_restored",
    ]));
    expect(() => workspaceViewSchema.parse(saved)).not.toThrow();
    expect(() => canvasNodeSchema.parse(child)).not.toThrow();
    for (const event of emitted) expect(() => workspaceEventSchema.parse(event)).not.toThrow();
  });

  it("rejects harnesses that are not available in OpenCode plugin mode", async () => {
    const { runtime } = setup();
    const view = await runtime.createWorkspace({ name: "引擎校验", rootPath: process.cwd() });
    await expect(runtime.createNode({ workspaceId: view.workspace.id, prompt: "StepCode", harness: "stepcode" }))
      .rejects.toThrow("OpenCode plugin mode only supports the opencode harness");
  });

  it("imports native history and reconstructs parent links regardless of import order", async () => {
    const { store, sessions, runtime } = setup();
    const view = await runtime.createWorkspace({ name: "历史导入", rootPath: process.cwd() });
    const now = Date.now();
    sessions.seed({
      id: "ses_parent",
      title: "父会话",
      outcome: "succeeded",
      location: { directory: process.cwd() },
      time: { created: now, updated: now },
    }, [
      { id: "u1", type: "user", text: "原始任务", time: { created: now } },
      { id: "a1", type: "assistant", text: "已完成分析", time: { created: now, completed: now } },
    ]);
    sessions.seed({
      id: "ses_child",
      parentID: "ses_parent",
      title: "子会话",
      outcome: "succeeded",
      location: { directory: process.cwd() },
      time: { created: now, updated: now },
    }, [
      { id: "u2", type: "user", text: "继续检查", time: { created: now } },
      { id: "a2", type: "assistant", text: "检查完成", time: { created: now, completed: now } },
    ]);

    const imported = await runtime.importExternalSessions({
      workspaceId: view.workspace.id,
      sessions: [
        { provider: "opencode", id: "ses_child" },
        { provider: "opencode", id: "ses_parent" },
      ],
    });
    expect(imported.skipped).toBe(0);
    const parent = imported.nodes.find((node) => node.harnessSessionId === "ses_parent")!;
    const child = imported.nodes.find((node) => node.harnessSessionId === "ses_child")!;
    expect(child.parentNodeId).toBe(parent.id);
    expect(parent.summary).toBe("已完成分析");
    expect(parent.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

    const duplicate = await runtime.importExternalSessions({
      workspaceId: view.workspace.id,
      sessions: [
        { provider: "opencode", id: "ses_parent" },
        { provider: "opencode", id: "ses_child" },
      ],
    });
    expect(duplicate).toEqual({ nodes: [], skipped: 2 });
    expect(store.get(view.workspace.id).canvasNodes).toHaveLength(2);
  });

  it("discovers spawned children and projects native completion during event sync", async () => {
    const { store, sessions, runtime } = setup();
    const view = await runtime.createWorkspace({ name: "事件同步", rootPath: process.cwd() });
    const root = await runtime.createNode({ workspaceId: view.workspace.id, prompt: "启动任务" });
    const now = Date.now();
    sessions.seed({
      id: "ses_spawned",
      parentID: root.harnessSessionId!,
      title: "自动派生的子会话",
      outcome: "succeeded",
      location: { directory: process.cwd() },
      time: { created: now, updated: now },
    }, [{ id: "a3", type: "assistant", text: "子任务完成", time: { created: now, completed: now } }]);

    await runtime.syncWorkspace(view.workspace.id);
    let saved = store.get(view.workspace.id);
    const spawned = saved.canvasNodes.find((node) => node.harnessSessionId === "ses_spawned");
    expect(spawned?.parentNodeId).toBe(root.id);
    expect(spawned?.status).toBe("completed");

    const nativeRoot = await sessions.get({ sessionID: root.harnessSessionId! });
    delete nativeRoot.time.busy;
    nativeRoot.outcome = "succeeded";
    nativeRoot.time.updated = Date.now();
    sessions.seed(nativeRoot, [{ id: "a4", type: "assistant", text: "主任务完成", time: { created: Date.now(), completed: Date.now() } }]);
    await runtime.syncWorkspace(view.workspace.id);

    saved = store.get(view.workspace.id);
    expect(saved.canvasNodes.find((node) => node.id === root.id)).toMatchObject({ status: "completed", summary: "主任务完成" });
    expect(saved.workspace.status).toBe("draft");
  });

  it("lists external sessions with authoritative message counts and previews", async () => {
    const { sessions, runtime } = setup();
    const view = await runtime.createWorkspace({ name: "外部会话", rootPath: process.cwd() });
    const now = Date.now();
    sessions.seed({
      id: "ses_external",
      title: "外部历史会话",
      outcome: "succeeded",
      location: { directory: process.cwd() },
      time: { created: now, updated: now },
    }, [
      { id: "u1", type: "user", text: "原始问题", time: { created: now } },
      { id: "a1", type: "assistant", text: "历史答案", time: { created: now, completed: now } },
    ]);

    const listed = await runtime.listExternalSessions({ workspaceId: view.workspace.id });
    expect(listed).toEqual([expect.objectContaining({
      id: "ses_external",
      messageCount: 2,
      preview: "历史答案",
    })]);
  });

  it("does not treat OpenCode's historical busy timestamp as active after success", async () => {
    const { store, sessions, runtime } = setup();
    const view = await runtime.createWorkspace({ name: "状态投影", rootPath: process.cwd() });
    const root = await runtime.createNode({ workspaceId: view.workspace.id, prompt: "完成任务" });
    const native = await sessions.get({ sessionID: root.harnessSessionId! });
    native.outcome = "succeeded";
    native.time.idle = Date.now();
    sessions.seed(native, [{ id: "done", type: "assistant", text: "完成", time: { created: Date.now(), completed: Date.now() } }]);

    await runtime.syncWorkspace(view.workspace.id);
    expect(store.get(view.workspace.id).canvasNodes.find((node) => node.id === root.id)?.status).toBe("completed");
  });

  it("preserves native tool command details, output, errors and exit codes", () => {
    const now = Date.now();
    const messages = canvasMessages([{
      id: "assistant_1",
      type: "assistant",
      time: { created: now, completed: now },
      content: [
        {
          type: "tool", tool: "run_command", callID: "call_1",
          state: {
            status: "completed", input: { command: "printf hello" },
            content: [{ type: "text", text: "hello" }], metadata: { exit: 0, truncated: false },
          },
        },
        {
          type: "tool", tool: "run_command", callID: "call_2",
          state: {
            status: "error", input: { command: "exit 2" },
            content: [{ type: "text", text: "denied" }], error: { name: "ToolError", data: { message: "command failed" } },
          },
        },
      ],
    }]);

    expect(messages).toEqual([
      expect.objectContaining({
        id: "assistant_1:call_1", role: "tool", toolName: "run_command", toolCallId: "call_1", toolStatus: "completed",
        toolInput: { command: "printf hello" }, toolOutput: "hello", toolExitCode: 0,
      }),
      expect.objectContaining({
        id: "assistant_1:call_2", role: "tool", toolName: "run_command", toolCallId: "call_2", toolStatus: "error",
        toolInput: { command: "exit 2" }, toolOutput: "denied", toolError: "command failed",
      }),
    ]);
    expect(() => canvasNodeSchema.shape.messages.parse(messages)).not.toThrow();
  });

  it("reloads workspace snapshots and event history from plugin storage", async () => {
    const { storage, store, runtime } = setup();
    const view = await runtime.createWorkspace({ name: "持久化", rootPath: process.cwd() });
    await runtime.createNode({ workspaceId: view.workspace.id, prompt: "保存状态" });

    const reloaded = new WorkspaceStore(storage);
    await reloaded.load();
    const saved = reloaded.get(view.workspace.id);
    expect(saved.canvasNodes).toHaveLength(1);
    expect(saved.lastEventSequence).toBeGreaterThan(0);
    expect(reloaded.events(view.workspace.id, 0).events.length).toBe(saved.lastEventSequence);
  });
});
