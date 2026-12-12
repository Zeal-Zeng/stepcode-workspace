import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
  CanvasMessage,
  CanvasNode,
  CanvasNodeOrigin,
  HumanInputAnswerInput,
  HumanInputOption,
  HumanInputRequest,
  HarnessId,
  Id,
  ModelRef,
  WorkspaceView,
} from "@step-workspace/contracts";
import type {
  HarnessEvent,
  HarnessInput,
  HarnessRegistry,
  HarnessSessionHandle,
} from "@step-workspace/harness";
import { conflict, invalidInput, notFound } from "./errors.ts";
import { createId } from "./ids.ts";
import type { InMemoryWorkspaceRepository } from "./repository.ts";

export interface SimpleSessionRuntimeOptions {
  /** Max time without a harness event; 0 disables the idle timeout. */
  runTimeoutMs?: number;
  approvalTimeoutMs?: number;
  maxChildrenPerNode?: number;
  maxNodesPerWorkspace?: number;
}

export interface ImportedNodeInput {
  title: string;
  prompt: string;
  summary: string;
  messages: CanvasMessage[];
  origin: CanvasNodeOrigin;
  createdAt: string;
  updatedAt: string;
}

export interface ImportNodesResult {
  nodes: CanvasNode[];
  skipped: number;
}

interface AgentSessionResult {
  title: string | null;
  summary: string;
  childSessions: Array<{ prompt: string }>;
}

interface ApprovalRoute {
  workspaceId: Id;
  nodeId: Id;
  humanInputId: Id;
  harnessRequestId: Id;
  method: "confirm" | "select" | "input" | "editor";
  session: HarnessSessionHandle;
  timer: ReturnType<typeof setTimeout>;
}

type ApprovalRequestedEvent = Extract<HarnessEvent, { type: "approval_requested" }>;

const MAX_TITLE_LENGTH = 80;

export class SimpleSessionRuntime {
  private readonly sessions = new Map<Id, HarnessSessionHandle>();
  private readonly runningNodes = new Set<Id>();
  private readonly approvals = new Map<Id, ApprovalRoute>();

  constructor(
    private readonly repository: InMemoryWorkspaceRepository,
    private readonly harnesses: HarnessRegistry,
    private readonly options: SimpleSessionRuntimeOptions = {},
  ) {
    this.recoverInterrupted();
  }

  /** A restart drops every in-memory engine session; persisted `running` nodes can never settle on their own. */
  private recoverInterrupted(): void {
    for (const workspace of this.repository.listWorkspaces()) {
      const view = this.repository.getView(workspace.id);
      for (const node of view.canvasNodes) {
        if (node.status !== "starting" && node.status !== "running") continue;
        this.updateNode(workspace.id, node.id, {
          status: "stopped",
          error: "Interrupted by a server restart; send a message to continue",
        }, "canvas.node_stopped");
      }
      for (const request of view.humanInputs) {
        if (request.kind !== "tool_approval" || request.status !== "pending") continue;
        this.repository.appendEvent(workspace.id, "human_input.expired", {
          request: { ...request, status: "expired", answeredAt: new Date().toISOString() },
        }, { sessionId: request.blockingScope[0] ?? null });
      }
    }
  }

  createNode(workspaceId: Id, prompt: string, parentNodeId?: Id, model?: ModelRef, harness?: HarnessId): CanvasNode {
    const view = this.repository.getView(workspaceId);
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) throw invalidInput("Prompt is required");
    if (view.canvasNodes.length >= (this.options.maxNodesPerWorkspace ?? 50)) {
      throw conflict("Workspace session limit reached");
    }
    const parent = parentNodeId
      ? view.canvasNodes.find((node) => node.id === parentNodeId)
      : undefined;
    if (parentNodeId && !parent) throw notFound("Parent session not found");
    if (parent?.archivedAt) throw conflict("Restore the archived parent session before deriving a child");

    // Children inherit the parent's engine and model unless the caller overrides them.
    const selectedHarness = harness ?? parent?.harness ?? this.harnesses.default.id;
    const inherited = parent?.harness === selectedHarness ? modelRefOf(parent) : undefined;
    const selected = model ?? inherited;
    try {
      this.harnesses.get(selectedHarness);
    } catch (error) {
      throw invalidInput(error instanceof Error ? error.message : String(error));
    }

    const now = new Date().toISOString();
    const node: CanvasNode = {
      id: createId("node"),
      workspaceId,
      parentNodeId: parentNodeId ?? null,
      title: cleanPrompt.split("\n")[0]!.slice(0, MAX_TITLE_LENGTH),
      titleSource: "prompt",
      prompt: cleanPrompt,
      status: "starting",
      harness: selectedHarness,
      ...(selected ? { modelProvider: selected.provider, modelId: selected.modelId } : {}),
      harnessSessionId: null,
      summary: "",
      handoffSummary: parent ? this.buildHandoff(parent) : "",
      messages: [this.message("user", cleanPrompt, now)],
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repository.appendEvent(workspaceId, "canvas.node_created", { node });
    void this.runNode(node);
    return node;
  }

  /** Materialize external sessions as completed canvas nodes; never starts a StepCode run. */
  importNodes(workspaceId: Id, inputs: ImportedNodeInput[]): ImportNodesResult {
    const view = this.repository.getView(workspaceId);
    const existing = new Set(
      view.canvasNodes
        .filter((node) => node.origin)
        .map((node) => `${node.origin!.provider}:${node.origin!.sessionId}`),
    );
    const seen = new Set<string>();
    const unique = inputs.filter((input) => {
      const key = `${input.origin.provider}:${input.origin.sessionId}`;
      if (existing.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const skipped = inputs.length - unique.length;
    if (view.canvasNodes.length + unique.length > (this.options.maxNodesPerWorkspace ?? 50)) {
      throw conflict("Workspace session limit reached");
    }

    const created: CanvasNode[] = [];
    for (const input of unique) {
      const title = input.title.trim().slice(0, MAX_TITLE_LENGTH) || "导入的会话";
      const node: CanvasNode = {
        id: createId("node"),
        workspaceId,
        parentNodeId: null,
        title,
        titleSource: "import",
        prompt: input.prompt || title,
        status: "completed",
        harness: input.origin.provider === "opencode" ? "opencode" : "stepcode",
        harnessSessionId: input.origin.provider === "opencode" ? input.origin.sessionId : null,
        summary: input.summary,
        handoffSummary: "",
        messages: input.messages,
        error: null,
        origin: input.origin,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      };
      this.repository.appendEvent(workspaceId, "canvas.node_created", { node });
      created.push(node);
    }
    return { nodes: created, skipped };
  }

  /** Archive hides the node and its subtree from the default canvas; restore brings it back. */
  setArchived(workspaceId: Id, nodeId: Id, archived: boolean): CanvasNode {
    const nodes = this.repository.getView(workspaceId).canvasNodes;
    const node = nodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw notFound("Session node not found");
    if (Boolean(node.archivedAt) === archived) return node;
    if (archived) {
      const subtree = new Set([nodeId]);
      for (let grew = true; grew;) {
        grew = false;
        for (const candidate of nodes) {
          if (candidate.parentNodeId && subtree.has(candidate.parentNodeId) && !subtree.has(candidate.id)) {
            subtree.add(candidate.id);
            grew = true;
          }
        }
      }
      if (nodes.some((candidate) => subtree.has(candidate.id) && ["starting", "running"].includes(candidate.status))) {
        throw conflict("Stop running sessions in this subtree before archiving");
      }
    }
    return this.updateNode(
      workspaceId,
      nodeId,
      { archivedAt: archived ? new Date().toISOString() : null },
      archived ? "canvas.node_archived" : "canvas.node_restored",
    );
  }

  async sendMessage(workspaceId: Id, nodeId: Id, text: string): Promise<CanvasNode> {
    const started = await this.startMessage(workspaceId, nodeId, text);
    return started.done;
  }

  /**
   * Start a turn and return as soon as the engine is running. Completion is pushed
   * through repository events, so HTTP callers do not hold a request for the whole run.
   */
  async startMessage(workspaceId: Id, nodeId: Id, text: string): Promise<{ node: CanvasNode; done: Promise<CanvasNode> }> {
    const view = this.repository.getView(workspaceId);
    const node = view.canvasNodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw notFound("Session node not found");
    const cleanText = text.trim();
    if (!cleanText) throw invalidInput("Message is required");
    if (this.runningNodes.has(nodeId)) throw conflict("Session is still running");
    if (node.archivedAt) throw conflict("Restore the archived session before continuing it");

    this.appendMessage(workspaceId, nodeId, this.message("user", cleanText));
    this.runningNodes.add(nodeId);
    // The in-mession handle can be gone after an API restart. OpenCode nodes
    // reattach to their native session; other engines replay the saved transcript.
    const hadSession = this.sessions.has(nodeId);
    const resumeSessionId = this.resumeSessionId(node);
    let session = this.sessions.get(nodeId);
    try {
      if (!session) {
        session = await this.startSession(workspaceId, node, resumeSessionId ?? undefined);
        this.sessions.set(nodeId, session);
      }
      this.updateNode(workspaceId, nodeId, {
        status: "running",
        harnessSessionId: session.id,
        error: null,
      }, "canvas.node_started");
      const latest = this.getNode(workspaceId, nodeId);
      const prompt = this.buildFollowUpPrompt(latest, cleanText, !hadSession && !resumeSessionId);
      return { node: latest, done: this.completeMessage(workspaceId, nodeId, session, prompt) };
    } catch (error) {
      this.runningNodes.delete(nodeId);
      if (session) {
        await session.close().catch(() => undefined);
        this.sessions.delete(nodeId);
      }
      this.updateNode(workspaceId, nodeId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      }, "canvas.node_failed");
      throw error;
    }
  }

  private async completeMessage(
    workspaceId: Id,
    nodeId: Id,
    session: HarnessSessionHandle,
    prompt: string,
  ): Promise<CanvasNode> {
    try {
      const resultText = await this.runSession(session, prompt, workspaceId, nodeId);
      const result = this.parseResult(resultText);
      const current = this.getNode(workspaceId, nodeId);
      this.updateNode(workspaceId, nodeId, {
        status: "completed",
        summary: result.summary,
        ...this.autoTitlePatch(current, result.title),
      }, "canvas.node_completed");
      this.spawnChildren(workspaceId, nodeId, result.childSessions);
      return this.getNode(workspaceId, nodeId);
    } catch (error) {
      await session.close().catch(() => undefined);
      this.sessions.delete(nodeId);
      this.updateNode(workspaceId, nodeId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      }, "canvas.node_failed");
      throw error;
    } finally {
      this.cancelApprovalsForNode(workspaceId, nodeId);
      this.runningNodes.delete(nodeId);
    }
  }

  /** Rename a session node; a user rename is never overwritten by automatic titles. */
  renameNode(workspaceId: Id, nodeId: Id, title: string): CanvasNode {
    const node = this.getNode(workspaceId, nodeId);
    const cleanTitle = normalizeTitle(title);
    if (!cleanTitle) throw invalidInput("Title is required");
    if (cleanTitle === node.title && node.titleSource === "user") return node;
    return this.updateNode(
      workspaceId,
      nodeId,
      { title: cleanTitle, titleSource: "user" },
      "canvas.node_renamed",
    );
  }

  /**
   * Switch the model for a session node. The choice is persisted on the node and
   * pushed to a live engine session so the next turn uses it; a busy session is
   * rejected because mid-turn switching is engine-specific. `null` resets the node
   * to the engine default: the live session is closed so the next turn starts a
   * fresh process without `--model`, replaying the transcript from the node.
   */
  async setNodeModel(workspaceId: Id, nodeId: Id, model: ModelRef | null): Promise<CanvasNode> {
    const node = this.getNode(workspaceId, nodeId);
    if (node.archivedAt) throw conflict("Restore the archived session before switching models");
    if (this.runningNodes.has(nodeId) || ["starting", "running"].includes(node.status)) {
      throw conflict("Wait for the session to finish before switching models");
    }
    const current = modelRefOf(node);
    if (!model) {
      if (!current) return node;
      const session = this.sessions.get(nodeId);
      if (session) {
        this.sessions.delete(nodeId);
        await session.close().catch(() => undefined);
      }
      return this.updateNode(workspaceId, nodeId, {
        modelProvider: null,
        modelId: null,
      }, "canvas.node_model_changed");
    }
    if (current?.provider === model.provider && current?.modelId === model.modelId) {
      return node;
    }
    const session = this.sessions.get(nodeId);
    if (session) {
      try {
        await session.send({ type: "set_model", provider: model.provider, modelId: model.modelId });
      } catch (error) {
        throw invalidInput(`Could not switch model: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.updateNode(workspaceId, nodeId, {
      modelProvider: model.provider,
      modelId: model.modelId,
    }, "canvas.node_model_changed");
  }

  stopNode(workspaceId: Id, nodeId: Id): CanvasNode {
    const view = this.repository.getView(workspaceId);
    const node = view.canvasNodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw notFound("Session node not found");
    this.cancelApprovalsForNode(workspaceId, nodeId);
    const session = this.sessions.get(nodeId);
    if (session) {
      this.sessions.delete(nodeId);
      void session.close();
    }
    this.runningNodes.delete(nodeId);
    const stopped = this.updateNode(workspaceId, nodeId, {
      status: "stopped",
      updatedAt: new Date().toISOString(),
    }, "canvas.node_stopped");
    return stopped;
  }

  private buildHandoff(parent: CanvasNode): string {
    const active = parent.status === "starting" || parent.status === "running";
    let resultLine = "Parent result: (not finished yet)";
    if (active) {
      const lastUserIndex = parent.messages.findLastIndex((message) => message.role === "user");
      const partialResult = parent.messages
        .slice(lastUserIndex + 1)
        .reverse()
        .find((message) => message.role === "assistant" && message.content.trim())
        ?.content.trim();
      resultLine = partialResult
        ? `Parent result (in progress): ${partialResult.slice(0, 2000)}`
        : "Parent result: (in progress, no output yet)";
    } else if (parent.summary.trim()) {
      resultLine = `Parent result: ${parent.summary.trim()}`;
    }
    return [`Parent task: ${parent.prompt}`, resultLine].join("\n");
  }

  private async runNode(node: CanvasNode): Promise<void> {
    if (this.runningNodes.has(node.id)) return;
    this.runningNodes.add(node.id);
    let session: HarnessSessionHandle | undefined;
    try {
      const view = this.repository.getView(node.workspaceId);
      session = await this.startSession(node.workspaceId, node);
      this.sessions.set(node.id, session);
      this.updateNode(node.workspaceId, node.id, {
        status: "running",
        harnessSessionId: session.id,
        error: null,
      }, "canvas.node_started");

      const prompt = [
        "You are a Step Workspace session node.",
        "Complete the user's task directly. Do not create a workflow or a complex task graph.",
        "If independent child sessions would help, you may request them in childSessions.",
        "Return ONLY valid JSON with this shape:",
        JSON.stringify({ title: "short session title", summary: "concise result", childSessions: [{ prompt: "independent child task" }] }),
        "The title must be a concise label (max 80 characters) in the user's language.",
        node.handoffSummary ? `Handoff context from parent:\n${node.handoffSummary}` : "",
        `Your task:\n${node.prompt}`,
      ].filter(Boolean).join("\n\n");

      const text = await this.runSession(session, prompt, node.workspaceId, node.id);
      const result = this.parseResult(text);
      const current = this.getNode(node.workspaceId, node.id);
      this.updateNode(node.workspaceId, node.id, {
        status: "completed",
        summary: result.summary,
        error: null,
        ...this.autoTitlePatch(current, result.title),
      }, "canvas.node_completed");
      this.spawnChildren(node.workspaceId, node.id, result.childSessions);
    } catch (error) {
      if (session) {
        await session.close().catch(() => undefined);
        this.sessions.delete(node.id);
      }
      this.updateNode(node.workspaceId, node.id, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      }, "canvas.node_failed");
    } finally {
      this.cancelApprovalsForNode(node.workspaceId, node.id);
      this.runningNodes.delete(node.id);
    }
  }

  private async startSession(workspaceId: Id, node: CanvasNode, resumeSessionId?: string): Promise<HarnessSessionHandle> {
    const view = this.repository.getView(workspaceId);
    const model = modelRefOf(node);
    return this.harnesses.get(node.harness).startSession({
      workspaceId,
      taskId: node.id,
      role: node.parentNodeId ? "child" : "main",
      cwd: resolveWorkspaceRoot(view.workspace.rootPath),
      ...(model ? { modelRef: model } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
  }

  private resumeSessionId(node: CanvasNode): string | null {
    if (node.harness !== "opencode") return null;
    if (node.harnessSessionId) return node.harnessSessionId;
    return node.origin?.provider === "opencode" ? node.origin.sessionId : null;
  }

  private buildFollowUpPrompt(node: CanvasNode, text: string, includeHistory: boolean): string {
    const history = includeHistory
      ? node.messages.map((message) => `${message.role}: ${message.content}`).join("\n\n")
      : "";
    const handoff = node.handoffSummary ? `Handoff context from parent:\n${node.handoffSummary}` : "";
    return [
      "Continue this Step Workspace session.",
      "Answer the user's new message directly. Do not create a workflow.",
      "If independent child sessions would help, you may request them in childSessions.",
      "Return ONLY valid JSON with this shape:",
      JSON.stringify({ title: "short session title", summary: "concise result", childSessions: [{ prompt: "independent child task" }] }),
      "The title must be a concise label (max 80 characters) in the user's language.",
      handoff,
      history ? `Previous conversation:\n${history}` : "",
      `New user message:\n${text}`,
    ].filter(Boolean).join("\n\n");
  }

  private async runSession(
    session: HarnessSessionHandle,
    prompt: string,
    workspaceId: Id,
    nodeId: Id,
  ): Promise<string> {
    const events: HarnessEvent[] = [];
    const activeToolMessages = new Map<string, string>();
    let replaying = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    const timeout = this.options.runTimeoutMs ?? 600_000;
    let resolve!: (value: string) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const armTimeout = () => {
      clearTimeout(timer);
      timer = undefined;
      if (timeout <= 0) return;
      timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`Session idle for ${timeout}ms`));
      }, timeout);
    };

    unsubscribe = session.subscribe((event) => {
      if (replaying) return;
      armTimeout();
      events.push(event);
      if (event.type === "assistant_message") {
        this.appendMessage(workspaceId, nodeId, this.message("assistant", assistantDisplayText(event.text)));
      }
      if (event.type === "tool_start") {
        const message = this.message("tool", `执行 ${event.toolName}`, undefined, {
          toolName: event.toolName,
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          toolStatus: "running",
          ...(event.input !== undefined ? { toolInput: event.input } : {}),
        });
        this.appendMessage(workspaceId, nodeId, message);
        activeToolMessages.set(event.toolCallId ?? event.toolName, message.id);
      }
      if (event.type === "tool_end") {
        const key = event.toolCallId ?? event.toolName;
        const messageId = activeToolMessages.get(key);
        activeToolMessages.delete(key);
        const exit = event.exitCode !== undefined ? ` · 退出码 ${event.exitCode}` : "";
        const content = event.isError ? `${event.toolName} 执行失败${exit}` : `${event.toolName} 已完成${exit}`;
        const details: Partial<Pick<CanvasMessage, "toolName" | "toolCallId" | "toolStatus" | "toolOutput" | "toolError" | "toolExitCode">> = {
          toolName: event.toolName,
          toolStatus: event.isError ? "error" : "completed",
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          ...(event.output !== undefined ? { toolOutput: event.output } : {}),
          ...(event.error ? { toolError: event.error } : {}),
          ...(event.exitCode !== undefined ? { toolExitCode: event.exitCode } : {}),
        };
        if (messageId) this.updateMessage(workspaceId, nodeId, messageId, { content, ...details });
        else this.appendMessage(workspaceId, nodeId, this.message("tool", content, undefined, details));
      }
      if (event.type === "approval_requested") {
        this.requestApproval(workspaceId, nodeId, session, event);
      }
      if (event.type === "approval_expired") {
        const route = this.findApprovalByHarnessRequestId(event.requestId, session);
        if (route) void this.finishApproval(route, { cancelled: true }, "expired").catch(() => undefined);
      }
      if (event.type === "settled") {
        clearTimeout(timer);
        unsubscribe();
        resolve(assistantText(events));
      }
      if (event.type === "failed") {
        clearTimeout(timer);
        unsubscribe();
        reject(new Error(`Session failed: ${event.message}`));
      }
    });
    replaying = false;
    armTimeout();
    session.send({ type: "prompt", text: prompt }).catch((error) => {
      clearTimeout(timer);
      unsubscribe();
      reject(error);
    });
    return promise;
  }

  async answerApproval(workspaceId: Id, requestId: Id, input: HumanInputAnswerInput): Promise<WorkspaceView> {
    const route = this.approvals.get(requestId);
    if (!route || route.workspaceId !== workspaceId) throw conflict("Approval request is not active");
    await this.finishApproval(route, input, "answered");
    return this.repository.getView(workspaceId);
  }

  private requestApproval(
    workspaceId: Id,
    nodeId: Id,
    session: HarnessSessionHandle,
    event: ApprovalRequestedEvent,
  ): void {
    if (this.findApprovalByHarnessRequestId(event.requestId, session)) return;
    const timeoutMs = event.timeoutMs ?? this.options.approvalTimeoutMs ?? 300_000;
    const humanInputId = createId("hir");
    const now = new Date().toISOString();
    const request: HumanInputRequest = {
      id: humanInputId,
      workspaceId,
      kind: "tool_approval",
      question: event.title?.trim() || approvalQuestion(event.method),
      context: approvalContext(event),
      options: approvalOptions(event),
      recommendation: null,
      impact: "阻塞当前会话，超时或断开连接将自动拒绝",
      blockingScope: [nodeId],
      defaultBehavior: "pause_affected",
      status: "pending",
      requestedBy: "stepcode",
      answeredBy: null,
      answer: null,
      decisionId: null,
      metadata: {
        nodeId,
        harnessRequestId: event.requestId,
        method: event.method,
        details: event.details,
        ...(event.prefill !== undefined ? { prefill: event.prefill } : {}),
        ...(event.placeholder !== undefined ? { placeholder: event.placeholder } : {}),
      },
      createdAt: now,
      deadlineAt: new Date(Date.now() + timeoutMs).toISOString(),
      answeredAt: null,
    };
    try {
      this.repository.appendEvent(workspaceId, "human_input.requested", { request }, { sessionId: nodeId });
    } catch (error) {
      void session.send({ type: "approval_response", requestId: event.requestId, cancelled: true }).catch(() => undefined);
      throw error;
    }
    const timer = setTimeout(() => {
      const active = this.approvals.get(humanInputId);
      if (active) void this.finishApproval(active, { cancelled: true }, "expired").catch(() => undefined);
    }, timeoutMs);
    this.approvals.set(humanInputId, {
      workspaceId,
      nodeId,
      humanInputId,
      harnessRequestId: event.requestId,
      method: event.method,
      session,
      timer,
    });
  }

  private async finishApproval(
    route: ApprovalRoute,
    input: HumanInputAnswerInput,
    status: "answered" | "expired",
  ): Promise<void> {
    if (this.approvals.get(route.humanInputId) !== route) return;
    const view = this.repository.getView(route.workspaceId);
    const request = view.humanInputs.find((candidate) => candidate.id === route.humanInputId);
    if (!request || request.status !== "pending") return;
    if (status === "answered" && route.method === "select" && input.optionId
      && !request.options.some((option) => option.id === input.optionId)) {
      throw invalidInput("Unknown approval option");
    }
    const response = approvalResponse(route.harnessRequestId, route.method, input);
    clearTimeout(route.timer);
    this.approvals.delete(route.humanInputId);
    if (status === "answered") {
      try {
        await route.session.send(response);
      } catch (error) {
        const canceled: HumanInputRequest = {
          ...request,
          status: "canceled",
          answeredBy: "user",
          answer: { ...input },
          answeredAt: new Date().toISOString(),
        };
        this.repository.appendEvent(route.workspaceId, "human_input.answered", { request: canceled }, { sessionId: route.nodeId });
        throw conflict(`Could not answer approval: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      await route.session.send(response).catch(() => undefined);
    }

    const answered: HumanInputRequest = {
      ...request,
      status: status === "expired" ? "expired" : input.cancelled ? "canceled" : "answered",
      answeredBy: status === "expired" ? null : "user",
      answer: status === "expired" ? null : { ...input },
      answeredAt: new Date().toISOString(),
    };
    this.repository.appendEvent(
      route.workspaceId,
      status === "expired" ? "human_input.expired" : "human_input.answered",
      { request: answered },
      { sessionId: route.nodeId },
    );
  }

  private findApprovalByHarnessRequestId(requestId: Id, session: HarnessSessionHandle): ApprovalRoute | undefined {
    return [...this.approvals.values()].find((route) => route.harnessRequestId === requestId && route.session === session);
  }

  private cancelApprovalsForNode(workspaceId: Id, nodeId: Id): void {
    for (const route of [...this.approvals.values()]) {
      if (route.workspaceId !== workspaceId || route.nodeId !== nodeId) continue;
      void this.finishApproval(route, { cancelled: true }, "answered").catch(() => undefined);
    }
  }

  private spawnChildren(workspaceId: Id, parentNodeId: Id, children: AgentSessionResult["childSessions"]): void {
    const maxChildren = this.options.maxChildrenPerNode ?? 5;
    for (const child of children.slice(0, maxChildren)) {
      if (child.prompt.trim()) this.createNode(workspaceId, child.prompt, parentNodeId);
    }
  }

  /** Automatic titles only replace the initial prompt-derived title, never user or imported titles. */
  private autoTitlePatch(node: CanvasNode, title: string | null): Partial<CanvasNode> {
    const source = node.titleSource ?? (node.origin ? "import" : "prompt");
    if (source !== "prompt" || !title) return {};
    const cleanTitle = normalizeTitle(title);
    return cleanTitle ? { title: cleanTitle, titleSource: "agent" } : {};
  }

  private parseResult(text: string): AgentSessionResult {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1)) as {
          title?: unknown;
          summary?: unknown;
          childSessions?: unknown;
        };
        const childSessions = Array.isArray(parsed.childSessions)
          ? parsed.childSessions.flatMap((child) => {
              if (typeof child !== "object" || child === null) return [];
              const prompt = (child as { prompt?: unknown }).prompt;
              return typeof prompt === "string" && prompt.trim() ? [{ prompt }] : [];
            })
          : [];
        return {
          title: typeof parsed.title === "string" ? normalizeTitle(parsed.title) || null : null,
          summary: typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary
            : text.slice(0, 2000),
          childSessions,
        };
      } catch {
        // Fall through to plain-text result.
      }
    }
    return { title: null, summary: text.slice(0, 2000) || "Session completed", childSessions: [] };
  }

  private message(
    role: CanvasMessage["role"],
    content: string,
    timestamp = new Date().toISOString(),
    tool?: Partial<Pick<CanvasMessage, "toolName" | "toolCallId" | "toolStatus" | "toolInput" | "toolOutput" | "toolError" | "toolExitCode">>,
  ): CanvasMessage {
    return {
      id: createId("msg"),
      role,
      content,
      timestamp,
      ...tool,
    };
  }

  private appendMessage(workspaceId: Id, nodeId: Id, message: CanvasMessage): CanvasMessage {
    this.updateNode(workspaceId, nodeId, { messages: [...this.getNode(workspaceId, nodeId).messages, message] }, "canvas.node_progress");
    return message;
  }

  private updateMessage(workspaceId: Id, nodeId: Id, messageId: Id, patch: Partial<CanvasMessage>): void {
    const node = this.getNode(workspaceId, nodeId);
    this.updateNode(workspaceId, nodeId, {
      messages: node.messages.map((message) => message.id === messageId ? { ...message, ...patch } : message),
    }, "canvas.node_progress");
  }

  private getNode(workspaceId: Id, nodeId: Id): CanvasNode {
    const node = this.repository.getView(workspaceId).canvasNodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw notFound("Session node not found");
    return node;
  }

  private updateNode(
    workspaceId: Id,
    nodeId: Id,
    patch: Partial<CanvasNode>,
    eventType: "canvas.node_started" | "canvas.node_progress" | "canvas.node_completed" | "canvas.node_failed" | "canvas.node_stopped" | "canvas.node_renamed" | "canvas.node_model_changed" | "canvas.node_archived" | "canvas.node_restored",
  ): CanvasNode {
    const current = this.getNode(workspaceId, nodeId);
    const node: CanvasNode = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.repository.appendEvent(workspaceId, eventType, { node });
    return node;
  }
}

function approvalQuestion(method: ApprovalRequestedEvent["method"]): string {
  switch (method) {
    case "confirm": return "StepCode 请求确认";
    case "select": return "StepCode 请求选择";
    case "input": return "StepCode 请求输入";
    case "editor": return "StepCode 请求编辑内容";
  }
}

function approvalContext(event: ApprovalRequestedEvent): string {
  const parts: string[] = [];
  if (event.message) parts.push(event.message);
  if (event.placeholder) parts.push(`输入提示：${event.placeholder}`);
  if (event.prefill) parts.push(`预填内容：\n${event.prefill}`);
  if (Object.keys(event.details).length > 0) parts.push(`请求详情：\n${JSON.stringify(event.details, null, 2)}`);
  return parts.join("\n\n") || "Agent 请求用户处理一个交互式确认。";
}

function approvalOptions(event: ApprovalRequestedEvent): HumanInputOption[] {
  if (event.method === "confirm") {
    return [
      { id: "allow", title: "允许一次", description: "仅允许本次操作", recommended: false },
      { id: "deny", title: "拒绝", description: "不执行该操作", recommended: true },
    ];
  }
  if (event.method === "select") {
    return (event.options ?? []).map((option) => ({
      id: option,
      title: option,
      description: "",
      recommended: false,
    }));
  }
  return [];
}

function approvalResponse(
  requestId: Id,
  method: ApprovalRequestedEvent["method"],
  input: HumanInputAnswerInput,
): HarnessInput {
  if (input.cancelled) return { type: "approval_response", requestId, cancelled: true };
  if (method === "confirm") {
    if (input.confirmed === undefined) throw invalidInput("A confirmation answer is required");
    return { type: "approval_response", requestId, confirmed: input.confirmed };
  }
  if (method === "select") {
    if (!input.optionId) throw invalidInput("A selection answer is required");
    return { type: "approval_response", requestId, value: input.optionId };
  }
  if (input.text === undefined) throw invalidInput("A text answer is required");
  return { type: "approval_response", requestId, value: input.text };
}

function normalizeTitle(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_LENGTH);
}

function modelRefOf(node: CanvasNode): ModelRef | undefined {
  return node.modelProvider && node.modelId
    ? { provider: node.modelProvider, modelId: node.modelId }
    : undefined;
}

function resolveWorkspaceRoot(rootPath: string): string {
  const expanded = rootPath.startsWith("~/") ? join(homedir(), rootPath.slice(2)) : rootPath;
  const absolute = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new Error(`Workspace root does not exist or is not a directory: ${absolute}`);
  }
  return absolute;
}

function assistantDisplayText(content: string): string {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(content.slice(start, end + 1)) as { summary?: unknown };
      if (typeof parsed.summary === "string" && parsed.summary.trim()) return parsed.summary;
    } catch {
      // Keep the original content when it is not structured output.
    }
  }
  return content;
}

function assistantText(events: HarnessEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "assistant_message") return event.text;
  }
  return "";
}
