import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HarnessId } from "@step-workspace/contracts";
import type {
  HarnessAdapter,
  HarnessEvent,
  HarnessInput,
  HarnessSessionHandle,
  StartSessionOptions,
} from "@step-workspace/harness";
import { HarnessRegistry } from "@step-workspace/harness";
import { InMemoryWorkspaceRepository } from "../src/repository.ts";
import { SimpleSessionRuntime } from "../src/simple-session-runtime.ts";

class ScriptedSession implements HarnessSessionHandle {
  readonly sentInputs: HarnessInput[] = [];

  constructor(
    readonly id: string,
    private readonly response: unknown,
    private readonly prompts?: string[],
    private readonly toolEvents: HarnessEvent[] = [],
  ) {}

  async send(input: HarnessInput): Promise<void> {
    this.sentInputs.push(input);
    if (input.type === "prompt") this.prompts?.push(input.text);
    const events: HarnessEvent[] = [
      ...this.toolEvents,
      { type: "assistant_message", text: JSON.stringify(this.response) },
      { type: "settled" },
    ];
    for (const event of events) {
      for (const listener of this.listeners) listener(event);
    }
  }

  private readonly listeners = new Set<(event: HarnessEvent) => void>();

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

class ScriptedAdapter implements HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  readonly prompts: string[] = [];
  readonly startOptions: StartSessionOptions[] = [];
  readonly sessions: ScriptedSession[] = [];
  private counter = 0;

  constructor(private readonly toolEvents: HarnessEvent[] = [], id: HarnessId = "stepcode") {
    this.id = id;
    this.name = `${id}-scripted`;
  }

  async startSession(options: StartSessionOptions): Promise<HarnessSessionHandle> {
    this.startOptions.push(options);
    const response = options.role === "child"
      ? { title: "Child result title", summary: "child completed", childSessions: [] }
      : { title: "Root result title", summary: "root completed", childSessions: [{ prompt: " investigate the child problem" }] };
    const session = new ScriptedSession(options.resumeSessionId ?? `scripted-${++this.counter}`, response, this.prompts, this.toolEvents);
    this.sessions.push(session);
    return session;
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "scripted-1" };
  }
}

class HeldSession implements HarnessSessionHandle {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();

  constructor(readonly id: string) {}

  async send(input: HarnessInput): Promise<void> {
    if (input.type !== "prompt") return;
    this.emit({ type: "assistant_message", text: "partial parent output" });
  }

  settle(): void {
    this.emit({ type: "assistant_message", text: JSON.stringify({ summary: "parent finished", childSessions: [] }) });
    this.emit({ type: "settled" });
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class HeldAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "held";
  readonly held = new HeldSession("held-parent");
  private childCounter = 0;

  async startSession(options: StartSessionOptions): Promise<HarnessSessionHandle> {
    if (options.role === "child") {
      return new ScriptedSession(`held-child-${++this.childCounter}`, { summary: "child completed", childSessions: [] });
    }
    return this.held;
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "held-1" };
  }
}

class PacedSession implements HarnessSessionHandle {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(readonly id: string) {}

  async send(input: HarnessInput): Promise<void> {
    if (input.type !== "prompt") return;
    this.later(() => this.emit({
      type: "assistant_message",
      text: JSON.stringify({ summary: "slow completed", childSessions: [] }),
    }), 60);
    this.later(() => this.emit({ type: "settled" }), 120);
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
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

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class PacedAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "paced";
  private counter = 0;

  async startSession(): Promise<HarnessSessionHandle> {
    return new PacedSession(`paced-${++this.counter}`);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "paced-1" };
  }
}

class ApprovalSession implements HarnessSessionHandle {
  readonly responses: HarnessInput[] = [];
  private readonly listeners = new Set<(event: HarnessEvent) => void>();

  constructor(
    readonly id = "approval-session",
    private readonly requestId = "ui-1",
  ) {}

  send(input: HarnessInput): Promise<void> {
    this.responses.push(input);
    if (input.type === "prompt") {
      this.emit({
        type: "approval_requested",
        requestId: this.requestId,
        method: "confirm",
        title: "允许执行高风险命令？",
        message: "git reset --hard origin/main",
        details: { command: "git reset --hard origin/main", cwd: "/tmp/project" },
      });
      return Promise.resolve();
    }
    if (input.type === "approval_response") {
      this.emit({ type: "assistant_message", text: JSON.stringify({ summary: "approval handled", childSessions: [] }) });
      this.emit({ type: "settled" });
    }
    return Promise.resolve();
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class ApprovalAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "approval";
  readonly session = new ApprovalSession();

  async startSession(): Promise<HarnessSessionHandle> {
    return this.session;
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "approval-1" };
  }
}

class ConcurrentApprovalAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "concurrent-approval";
  readonly sessions: ApprovalSession[] = [];

  async startSession(): Promise<HarnessSessionHandle> {
    const session = new ApprovalSession(`approval-${this.sessions.length + 1}`);
    this.sessions.push(session);
    return session;
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "concurrent-approval-1" };
  }
}

function createRuntime(): { runtime: SimpleSessionRuntime; repository: InMemoryWorkspaceRepository; rootPath: string; adapter: ScriptedAdapter } {
  const repository = new InMemoryWorkspaceRepository();
  const adapter = new ScriptedAdapter();
  const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000 });
  const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-simple-test-"));
  return { runtime, repository, rootPath, adapter };
}

describe("SimpleSessionRuntime", () => {
  it("does not time out while StepCode keeps emitting events", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([new PacedAdapter()]), { runTimeoutMs: 100 });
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

  it("keeps tool input, output, exit code and errors on one call record", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new ScriptedAdapter([
      { type: "tool_start", toolName: "run_command", toolCallId: "call_1", input: { command: "printf hello" } },
      { type: "tool_end", toolName: "run_command", toolCallId: "call_1", isError: false, output: "hello", exitCode: 0 },
      { type: "tool_start", toolName: "run_command", toolCallId: "call_2", input: { command: "exit 2" } },
      { type: "tool_end", toolName: "run_command", toolCallId: "call_2", isError: true, output: "failed", error: "command failed", exitCode: 2 },
    ]);
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-tool-details-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Tool details", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Run commands");
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === root.id)?.status).toBe("completed");
      });

      const messages = repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === root.id)!.messages;
      expect(messages.filter((message) => message.role === "tool")).toEqual([
        expect.objectContaining({
          toolName: "run_command", toolCallId: "call_1", toolStatus: "completed",
          toolInput: { command: "printf hello" }, toolOutput: "hello", toolExitCode: 0,
        }),
        expect.objectContaining({
          toolName: "run_command", toolCallId: "call_2", toolStatus: "error",
          toolInput: { command: "exit 2" }, toolOutput: "failed", toolError: "command failed", toolExitCode: 2,
        }),
      ]);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("creates a tool approval request and sends the user's answer back to the harness", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new ApprovalAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000, approvalTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-approval-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Approval", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Run risky command");
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).humanInputs).toHaveLength(1);
      });
      const request = repository.getView(workspace.workspace.id).humanInputs[0]!;
      expect(request).toMatchObject({
        kind: "tool_approval",
        status: "pending",
        question: "允许执行高风险命令？",
        blockingScope: [root.id],
      });
      expect(request.context).toContain("git reset --hard origin/main");
      expect(request.metadata).toMatchObject({ nodeId: root.id, harnessRequestId: "ui-1", method: "confirm" });

      await runtime.answerApproval(workspace.workspace.id, request.id, { confirmed: true });
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === root.id)?.status).toBe("completed");
      });
      expect(adapter.session.responses).toContainEqual({ type: "approval_response", requestId: "ui-1", confirmed: true });
      expect(repository.getView(workspace.workspace.id).humanInputs[0]?.status).toBe("answered");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("expires unanswered tool approvals and cancels the engine dialog", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new ApprovalAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000, approvalTimeoutMs: 30 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-approval-timeout-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Approval timeout", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Run risky command");
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).humanInputs[0]?.status).toBe("expired");
      });
      expect(adapter.session.responses).toContainEqual({ type: "approval_response", requestId: "ui-1", cancelled: true });
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === root.id)?.status).toBe("completed");
      });
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("scopes duplicate harness request ids to their own session", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new ConcurrentApprovalAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000, approvalTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-approval-scope-test-"));
    const workspace = repository.createWorkspace({ name: "Approval scope", rootPath });
    try {
      const first = runtime.createNode(workspace.workspace.id, "First risky command");
      const second = runtime.createNode(workspace.workspace.id, "Second risky command");
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).humanInputs).toHaveLength(2);
      });
      const requests = repository.getView(workspace.workspace.id).humanInputs;
      const firstRequest = requests.find((request) => request.metadata?.nodeId === first.id)!;
      const secondRequest = requests.find((request) => request.metadata?.nodeId === second.id)!;
      expect(firstRequest.metadata?.harnessRequestId).toBe("ui-1");
      expect(secondRequest.metadata?.harnessRequestId).toBe("ui-1");

      await runtime.answerApproval(workspace.workspace.id, firstRequest.id, { confirmed: true });
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === first.id)?.status).toBe("completed");
      });
      expect(repository.getView(workspace.workspace.id).humanInputs.find((request) => request.id === secondRequest.id)?.status).toBe("pending");
      expect(adapter.sessions.flatMap((session) => session.responses).filter((input) => input.type === "approval_response")).toHaveLength(1);

      await runtime.answerApproval(workspace.workspace.id, secondRequest.id, { confirmed: false });
      await vi.waitFor(() => {
        expect(repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.id === second.id)?.status).toBe("completed");
      });
    } finally {
      for (const request of repository.getView(workspace.workspace.id).humanInputs.filter((candidate) => candidate.status === "pending")) {
        await runtime.answerApproval(workspace.workspace.id, request.id, { cancelled: true }).catch(() => undefined);
      }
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

  it("creates a root with the selected harness and lets children inherit it", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const stepcode = new ScriptedAdapter();
    const opencode = new ScriptedAdapter([], "opencode");
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([stepcode, opencode]), { runTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-harness-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Harness selection", rootPath });
      const root = runtime.createNode(workspace.workspace.id, "Run with OpenCode", undefined, undefined, "opencode");
      expect(root.harness).toBe("opencode");
      expect(opencode.startOptions).toHaveLength(1);
      expect(stepcode.startOptions).toHaveLength(0);

      await vi.waitFor(() => {
        const nodes = repository.getView(workspace.workspace.id).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });
      const child = repository.getView(workspace.workspace.id).canvasNodes.find((node) => node.parentNodeId === root.id)!;
      expect(child.harness).toBe("opencode");
      expect(opencode.startOptions).toHaveLength(2);
      expect(stepcode.startOptions).toHaveLength(0);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("does not inherit a parent model when the child switches harness", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const stepcode = new ScriptedAdapter();
    const opencode = new ScriptedAdapter([], "opencode");
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([stepcode, opencode]), { runTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-harness-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Harness model isolation", rootPath });
      const root = runtime.createNode(
        workspace.workspace.id,
        "Run with OpenCode",
        undefined,
        { provider: "opencode", modelId: "free-model" },
        "opencode",
      );
      await vi.waitFor(() => {
        const nodes = repository.getView(workspace.workspace.id).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const child = runtime.createNode(workspace.workspace.id, "Switch to StepCode", root.id, undefined, "stepcode");
      expect(child.harness).toBe("stepcode");
      expect(child.modelProvider).toBeUndefined();
      expect(child.modelId).toBeUndefined();
      expect(stepcode.startOptions[0]?.modelRef).toBeUndefined();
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
      expect(updated.harnessSessionId).toBe(before.harnessSessionId);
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
      expect(child.harnessSessionId).not.toBeNull();
      expect(child.harness).toBe("stepcode");
      expect(child.handoffSummary).toContain("Parent task: Inspect the project");

      const adapter = new ScriptedAdapter();
      const restarted = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000 });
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

  it("creates a manual child from a finished parent", async () => {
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

  it("creates a manual child from a running parent and snapshots its partial output", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new HeldAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 5000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-running-child-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Running child", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Long root task");

      await vi.waitFor(() => {
        const current = repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!;
        expect(current.status).toBe("running");
        expect(current.messages.some((message) => message.role === "assistant" && message.content === "partial parent output")).toBe(true);
      });

      const child = runtime.createNode(workspaceId, "Child while running", root.id);
      expect(child.parentNodeId).toBe(root.id);
      expect(child.handoffSummary).toContain("Parent task: Long root task");
      expect(child.handoffSummary).toContain("Parent result (in progress): partial parent output");

      await vi.waitFor(() => {
        const childNode = repository.getView(workspaceId).canvasNodes.find((node) => node.id === child.id)!;
        expect(childNode.status).toBe("completed");
      });

      adapter.held.settle();
      await vi.waitFor(() => {
        const current = repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!;
        expect(current.status).toBe("completed");
        expect(current.summary).toBe("parent finished");
      });

      const followUp = runtime.sendMessage(workspaceId, root.id, "Follow-up while running");
      await vi.waitFor(() => {
        const current = repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!;
        expect(current.status).toBe("running");
      });
      const secondChild = runtime.createNode(workspaceId, "Child of the follow-up", root.id);
      expect(secondChild.handoffSummary).toContain("Parent result (in progress): partial parent output");
      expect(secondChild.handoffSummary).not.toContain("parent finished");

      adapter.held.settle();
      await followUp;
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("returns from startMessage before the turn settles", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new HeldAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 5000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-async-message-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Async message", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Async root task");
      await vi.waitFor(() => {
        expect(repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!.status).toBe("running");
      });
      adapter.held.settle();
      await vi.waitFor(() => {
        expect(repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!.status).toBe("completed");
      });

      const started = await runtime.startMessage(workspaceId, root.id, "Async follow-up");
      expect(started.node.status).toBe("running");
      const running = repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!;
      expect(running.status).toBe("running");
      expect(running.messages.some((message) => message.role === "user" && message.content === "Async follow-up")).toBe(true);

      adapter.held.settle();
      const finished = await started.done;
      expect(finished.status).toBe("completed");
      expect(finished.messages.filter((message) => message.role === "assistant").at(-1)?.content).toBe("parent finished");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("marks nodes left running by a restart as stopped and resumable", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const held = new HeldAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([held]), { runTimeoutMs: 5000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-restart-recovery-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Restart recovery", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Interrupted task");
      await vi.waitFor(() => {
        expect(repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!.status).toBe("running");
      });

      const adapter = new ScriptedAdapter();
      const restarted = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000 });
      const recovered = repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!;
      expect(recovered.status).toBe("stopped");
      expect(recovered.error).toContain("server restart");

      await restarted.sendMessage(workspaceId, root.id, "Continue after restart");
      expect(repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!.status).toBe("completed");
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

  it("resumes an imported OpenCode session without replaying its native history", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const opencode = new ScriptedAdapter([], "opencode");
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([opencode]), { runTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-opencode-import-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "OpenCode import", rootPath });
      const workspaceId = workspace.workspace.id;
      const now = new Date().toISOString();
      const [imported] = runtime.importNodes(workspaceId, [{
        title: "Imported OpenCode session",
        prompt: "Original question",
        summary: "Original answer",
        messages: [
          { id: "old-user", role: "user", content: "Original question", timestamp: now },
          { id: "old-assistant", role: "assistant", content: "Original answer", timestamp: now },
        ],
        origin: { provider: "opencode", sessionId: "ses_imported", cwd: rootPath },
        createdAt: now,
        updatedAt: now,
      }]).nodes;
      expect(imported).toMatchObject({ harness: "opencode", harnessSessionId: "ses_imported" });

      await runtime.sendMessage(workspaceId, imported!.id, "Continue from the native session");
      expect(opencode.startOptions[0]?.resumeSessionId).toBe("ses_imported");
      expect(opencode.prompts[0]).toContain("Continue from the native session");
      expect(opencode.prompts[0]).not.toContain("Previous conversation:");
      expect(opencode.prompts[0]).not.toContain("Original question");
      expect(repository.getView(workspaceId).canvasNodes[0]?.harnessSessionId).toBe("ses_imported");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("uses the origin session id for legacy OpenCode imports without a stored native id", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const opencode = new ScriptedAdapter([], "opencode");
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-opencode-legacy-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Legacy OpenCode import", rootPath });
      const now = new Date().toISOString();
      repository.appendEvent(workspace.workspace.id, "canvas.node_created", { node: {
        id: "node_legacy",
        workspaceId: workspace.workspace.id,
        parentNodeId: null,
        title: "Legacy import",
        titleSource: "import",
        prompt: "Original question",
        status: "completed",
        harness: "opencode",
        harnessSessionId: null,
        summary: "Original answer",
        handoffSummary: "",
        messages: [],
        error: null,
        origin: { provider: "opencode", sessionId: "ses_legacy", cwd: rootPath },
        createdAt: now,
        updatedAt: now,
      } });
      const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([opencode]), { runTimeoutMs: 1000 });

      await runtime.sendMessage(workspace.workspace.id, "node_legacy", "Continue");
      expect(opencode.startOptions[0]?.resumeSessionId).toBe("ses_legacy");
      expect(repository.getView(workspace.workspace.id).canvasNodes[0]?.harnessSessionId).toBe("ses_legacy");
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

  it("passes the selected model to the harness and inherits it in child sessions", async () => {
    const { runtime, repository, rootPath, adapter } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Models", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Root task", undefined, { provider: "step", modelId: "step-3.7-flash" });
      expect(adapter.startOptions[0]?.modelRef).toEqual({ provider: "step", modelId: "step-3.7-flash" });

      await vi.waitFor(() => {
        const nodes = repository.getView(workspaceId).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const child = repository.getView(workspaceId).canvasNodes.find((node) => node.parentNodeId === root.id)!;
      expect(child.modelProvider).toBe("step");
      expect(child.modelId).toBe("step-3.7-flash");
      expect(adapter.startOptions[1]?.modelRef).toEqual({ provider: "step", modelId: "step-3.7-flash" });
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("switches the model on a live session and persists the choice", async () => {
    const { runtime, repository, rootPath, adapter } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Switch", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Root task");
      await vi.waitFor(() => {
        const nodes = repository.getView(workspaceId).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const before = repository.getView(workspaceId).canvasNodes.find((node) => node.id === root.id)!;
      const switched = await runtime.setNodeModel(workspaceId, root.id, { provider: "step", modelId: "step-3.5-flash" });
      expect(switched.modelProvider).toBe("step");
      expect(switched.modelId).toBe("step-3.5-flash");

      const session = adapter.sessions.find((candidate) => candidate.id === before.harnessSessionId)!;
      expect(session.sentInputs.at(-1)).toEqual({ type: "set_model", provider: "step", modelId: "step-3.5-flash" });
      expect(repository.getEvents(workspaceId).map((event) => event.type)).toContain("canvas.node_model_changed");

      const continued = await runtime.sendMessage(workspaceId, root.id, "Follow-up");
      expect(continued.harnessSessionId).toBe(before.harnessSessionId);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("resets to the engine default by dropping the live session and next start has no model", async () => {
    const { runtime, repository, rootPath, adapter } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Reset", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Root task", undefined, { provider: "step", modelId: "step-3.7-flash" });
      await vi.waitFor(() => {
        const nodes = repository.getView(workspaceId).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const cleared = await runtime.setNodeModel(workspaceId, root.id, null);
      expect(cleared.modelProvider ?? null).toBeNull();
      expect(cleared.modelId ?? null).toBeNull();
      expect(repository.getEvents(workspaceId).at(-1)?.type).toBe("canvas.node_model_changed");

      const continued = await runtime.sendMessage(workspaceId, root.id, "Use the default model");
      expect(continued.status).toBe("completed");
      const afterReset = adapter.startOptions.slice(2);
      expect(afterReset.length).toBeGreaterThan(0);
      expect(afterReset.every((options) => !("modelRef" in options))).toBe(true);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("persists a model switch when the live session is gone and uses it for the next run", async () => {
    const { runtime, repository, rootPath } = createRuntime();
    try {
      const workspace = repository.createWorkspace({ name: "Restarted", rootPath });
      const workspaceId = workspace.workspace.id;
      const root = runtime.createNode(workspaceId, "Root task");
      await vi.waitFor(() => {
        const nodes = repository.getView(workspaceId).canvasNodes;
        expect(nodes).toHaveLength(2);
        expect(nodes.every((node) => node.status === "completed")).toBe(true);
      });

      const adapter = new ScriptedAdapter();
      const restarted = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1000 });
      const switched = await restarted.setNodeModel(workspaceId, root.id, { provider: "step", modelId: "step-5" });
      expect(switched.modelId).toBe("step-5");

      await restarted.sendMessage(workspaceId, root.id, "Continue after restart");
      expect(adapter.startOptions[0]?.modelRef).toEqual({ provider: "step", modelId: "step-5" });
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("rejects switching the model while the session is running", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([new PacedAdapter()]), { runTimeoutMs: 1000 });
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-busy-test-"));
    try {
      const workspace = repository.createWorkspace({ name: "Busy", rootPath });
      const node = runtime.createNode(workspace.workspace.id, "Slow task");
      await expect(runtime.setNodeModel(workspace.workspace.id, node.id, { provider: "step", modelId: "step-5" }))
        .rejects.toThrow(/Wait for the session to finish/);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});
