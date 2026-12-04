import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  StartSessionOptions,
  StepCodeAdapter,
  StepCodeCommand,
  StepCodeEvent,
  StepCodeSessionHandle,
} from "@step-workspace/stepcode-adapter";
import { InMemoryWorkspaceRepository } from "../src/repository.ts";
import { SimpleSessionRuntime } from "../src/simple-session-runtime.ts";

class ScriptedSession implements StepCodeSessionHandle {
  constructor(
    readonly id: string,
    private readonly response: unknown,
    private readonly prompts?: string[],
  ) {}

  async send(command: StepCodeCommand): Promise<void> {
    if (command.type === "prompt" && typeof command.message === "string") {
      this.prompts?.push(command.message);
    }
    const events: StepCodeEvent[] = [
      { type: "agent_start", payload: {} },
      { type: "message_end", payload: { message: { role: "assistant", content: JSON.stringify(this.response) } } },
      { type: "agent_settled", payload: {} },
    ];
    for (const event of events) {
      for (const listener of this.listeners) listener(event);
    }
  }

  private readonly listeners = new Set<(event: StepCodeEvent) => void>();

  subscribe(listener: (event: StepCodeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

class ScriptedAdapter implements StepCodeAdapter {
  readonly name = "scripted";
  readonly prompts: string[] = [];
  private counter = 0;

  async startSession(options: StartSessionOptions): Promise<StepCodeSessionHandle> {
    const response = options.role === "child"
      ? { title: "Child result title", summary: "child completed", childSessions: [] }
      : { title: "Root result title", summary: "root completed", childSessions: [{ prompt: " investigate the child problem" }] };
    return new ScriptedSession(`scripted-${++this.counter}`, response, this.prompts);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "scripted-1" };
  }
}

class PacedSession implements StepCodeSessionHandle {
  private readonly listeners = new Set<(event: StepCodeEvent) => void>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(readonly id: string) {}

  async send(command: StepCodeCommand): Promise<void> {
    if (command.type !== "prompt") return;
    this.later(() => this.emit({ type: "agent_start", payload: {} }), 60);
    this.later(() => this.emit({
      type: "message_end",
      payload: { message: { role: "assistant", content: JSON.stringify({ summary: "slow completed", childSessions: [] }) } },
    }), 60);
    this.later(() => this.emit({ type: "agent_settled", payload: {} }), 120);
  }

  subscribe(listener: (event: StepCodeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.listeners.clear();
  }

  private later(action: () => void, delay: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      action();
    }, delay);
    this.timers.add(timer);
  }

  private emit(event: StepCodeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class PacedAdapter implements StepCodeAdapter {
  readonly name = "paced";
  private counter = 0;

  async startSession(): Promise<StepCodeSessionHandle> {
    return new PacedSession(`paced-${++this.counter}`);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "paced-1" };
  }
}

function createRuntime(): { runtime: SimpleSessionRuntime; repository: InMemoryWorkspaceRepository; rootPath: string } {
  const repository = new InMemoryWorkspaceRepository();
  const runtime = new SimpleSessionRuntime(repository, new ScriptedAdapter(), { runTimeoutMs: 1000 });
  const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-simple-test-"));
  return { runtime, repository, rootPath };
}

describe("SimpleSessionRuntime", () => {
  it("does not time out while StepCode keeps emitting events", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const runtime = new SimpleSessionRuntime(repository, new PacedAdapter(), { runTimeoutMs: 100 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-idle-test-"));
    vi.useFakeTimers();
    try {
      const workspace = repository.createWorkspace({ name: "Idle", rootPath });
      const node = runtime.createNode(workspace.workspace.id, "slow task");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(60);
      await vi.advanceTimersByTimeAsync(60);

      const updated = repository.getView(workspace.workspace.id).canvasNodes.find((candidate) => candidate.id === node.id)!;
      expect(updated.status).toBe("completed");
      expect(updated.summary).toBe("slow completed");
    } finally {
      vi.useRealTimers();
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("creates a root session and automatically derives a child with handoff context", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Simple", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Inspect the project");

      await vi.waitFor(() => {
        const nodes = repository.getView(workspace.workspace.id).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const nodes = repository.getView(workspace.workspace.id).canvasNodes;
      const child = nodes.find((node) => node.parentNodeId === root.id)!;
      expect(child.prompt).toContain("child problem");
      expect(child.handoffSummary).toContain("root completed");
      expect(child.summary).toBe("child completed");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("keeps the conversation and sends follow-up messages on the same node", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Chat", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Root task");
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes[0]?.status).toBe("completed");
      });
      const before = repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === root.id)!;
      expect(before.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

      const updated = await runtime.sendMessage(workspace.workspace.id, root.id, "Follow-up question");
      expect(updated.stepSessionId).toBe(before.stepSessionId);
      expect(updated.messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(updated.messages[2]?.content).toBe("Follow-up question");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("re-injects handoff and history when the live StepCode session is lost", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Lost session", rootPath });
      const workspaceId = workspace.workspace.id;
      runtime.createNode(workspaceId, "Inspect the project");

      await vi.waitFor(() => {
        const nodes = repository.getView(workspaceId).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const child = repository.getView(workspaceId).canvasNodes.find((node) => node.parentNodeId)!;
      expect(child.stepSessionId).not.toBeNull();
      expect(child.handoffSummary).toContain("Parent task: Inspect the project");

      const adapter = new ScriptedAdapter();
      const restarted = new SimpleSessionRuntime(repository, adapter, { runTimeoutMs: 1000 });
      await restarted.sendMessage(workspaceId, child.id, "你得到了啥上下文？");

      const prompt = adapter.prompts[adapter.prompts.length - 1] ?? "";
      expect(prompt).toContain("Handoff context from parent:");
      expect(prompt).toContain("Parent task: Inspect the project");
      expect(prompt).toContain("Parent result: root completed");
      expect(prompt).toContain("Previous conversation:");
      expect(prompt).toContain("investigate the child problem");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("creates a manual child session from a finished parent", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Manual", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Root task");
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes[0]?.status).toBe("completed");
      });

      const child = runtime.createNode(workspace.workspace.id, "Manual follow-up", root.id);
      expect(child.parentNodeId).toBe(root.id);
      expect(child.handoffSummary).toContain("Root task");
      expect(child.handoffSummary).toContain("root completed");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("uses the agent title and never overwrites a manual rename", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Titles", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "A very long original prompt");

      await vi.waitFor(() => {
        expect(repository.getView(workspaceId).canvasNodes[0]?.status).toBe("completed");
      });
      let node = repository.getView(workspaceId).canvasNodes.find((candidate) => candidate.id === root.id)!;
      expect(node.title).toBe("Root result title");
      expect(node.titleSource).toBe("agent");

      const renamed = runtime.renameNode(workspaceId, root.id, "  我手动改的标题  ");
      expect(renamed.title).toBe("我手动改的标题");
      expect(renamed.titleSource).toBe("user");

      await runtime.sendMessage(workspaceId, root.id, "Follow-up");
      node = repository.getView(workspaceId).canvasNodes.find((candidate) => candidate.id === root.id)!;
      expect(node.title).toBe("我手动改的标题");
      expect(node.titleSource).toBe("user");
      expect(repository.getEvents(workspaceId).map((event) => event.type)).toContain("canvas.node_renamed");

      expect(() => runtime.renameNode(workspaceId, root.id, "   ")).toThrow(/Title is required/);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("keeps the imported title instead of replacing it with an agent title", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Imported", rootPath });
      const workspaceId = workspace.workspace.id;
      const [imported] = runtime.importNodes(workspaceId, [{
        title: "Original imported title",
        prompt: "Imported prompt",
        summary: "Imported summary",
        messages: [],
        origin: { provider: "claude-code", sessionId: "session-1", cwd: rootPath },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }]).nodes;

      await runtime.sendMessage(workspaceId, imported!.id, "Continue");
      const node = repository.getView(workspaceId).canvasNodes.find((candidate) => candidate.id === imported!.id)!;
      expect(node.title).toBe("Original imported title");
      expect(node.titleSource).toBe("import");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("archives a finished subtree, blocks continuing it, and restores it", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Archive", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Root task");
      expect(() => runtime.setArchived(workspaceId, root.id, true)).toThrow(/Stop running sessions/);
      await vi.waitFor(() => {
        const nodes = repository.getView(workspaceId).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const archived = runtime.setArchived(workspaceId, root.id, true);
      expect(archived.archivedAt).toEqual(expect.any(String));
      expect(repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)?.archivedAt).toBe(archived.archivedAt);
      await expect(runtime.sendMessage(workspaceId, root.id, "More")).rejects.toThrow(/Restore the archived session/);
      expect(() => runtime.createNode(workspaceId, "Child", root.id)).toThrow(/Restore the archived parent/);

      const restored = runtime.setArchived(workspaceId, root.id, false);
      expect(restored.archivedAt).toBeNull();
      expect(repository.getEvents(workspaceId).map((event) => event.type)).toEqual(
        expect.arrayContaining(["canvas.node_archived", "canvas.node_restored"]),
      );
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});
