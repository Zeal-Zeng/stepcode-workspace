import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { CanvasMessage, CanvasNode, CanvasNodeOrigin, Id, WorkspaceView } from "@step-workspace/contracts";
import type {
  StepCodeAdapter,
  StepCodeEvent,
  StepCodeSessionHandle,
} from "@step-workspace/stepcode-adapter";
import { conflict, invalidInput, notFound } from "./errors.ts";
import { createId } from "./ids.ts";
import type { InMemoryWorkspaceRepository } from "./repository.ts";

export interface SimpleSessionRuntimeOptions {
  /** Max time without a StepCode event; 0 disables the idle timeout. */
  runTimeoutMs?: number;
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

const MAX_TITLE_LENGTH = 80;

export class SimpleSessionRuntime {
  private readonly sessions = new Map<Id, StepCodeSessionHandle>();
  private readonly runningNodes = new Set<Id>();

  constructor(
    private readonly repository: InMemoryWorkspaceRepository,
    private readonly adapter: StepCodeAdapter,
    private readonly options: SimpleSessionRuntimeOptions = {},
  ) {}

  createNode(workspaceId: Id, prompt: string, parentNodeId?: Id): CanvasNode {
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
    if (parent && ["starting", "running"].includes(parent.status)) {
      throw conflict("Wait for the parent session to finish before creating a manual child session");
    }
    if (parent?.archivedAt) throw conflict("Restore the archived parent session before deriving a child");

    const now = new Date().toISOString();
    const node: CanvasNode = {
      id: createId("node"),
      workspaceId,
      parentNodeId: parentNodeId ?? null,
      title: cleanPrompt.split("\n")[0]!.slice(0, MAX_TITLE_LENGTH),
      titleSource: "prompt",
      prompt: cleanPrompt,
      status: "starting",
      stepSessionId: null,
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
        stepSessionId: null,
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
    const view = this.repository.getView(workspaceId);
    const node = view.canvasNodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw notFound("Session node not found");
    const cleanText = text.trim();
    if (!cleanText) throw invalidInput("Message is required");
    if (this.runningNodes.has(nodeId)) throw conflict("Session is still running");
    if (node.archivedAt) throw conflict("Restore the archived session before continuing it");

    this.appendMessage(workspaceId, nodeId, this.message("user", cleanText));
    this.runningNodes.add(nodeId);
    // The in-memory session can be gone after an API restart; rebuild context from the node.
    const hadSession = this.sessions.has(nodeId);
    let session = this.sessions.get(nodeId);
    try {
      if (!session) {
        session = await this.startSession(workspaceId, node);
        this.sessions.set(nodeId, session);
      }
      this.updateNode(workspaceId, nodeId, { status: "running", error: null }, "canvas.node_started");
      const latest = this.getNode(workspaceId, nodeId);
      const prompt = this.buildFollowUpPrompt(latest, cleanText, !hadSession);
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
      if (session) {
        await session.close().catch(() => undefined);
        this.sessions.delete(nodeId);
      }
      this.updateNode(workspaceId, nodeId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      }, "canvas.node_failed");
      throw error;
    } finally {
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

  stopNode(workspaceId: Id, nodeId: Id): CanvasNode {
    const view = this.repository.getView(workspaceId);
    const node = view.canvasNodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw notFound("Session node not found");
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
    return [
      `Parent task: ${parent.prompt}`,
      parent.summary ? `Parent result: ${parent.summary}` : "Parent result: (not finished yet)",
    ].join("\n");
  }

  private async runNode(node: CanvasNode): Promise<void> {
    if (this.runningNodes.has(node.id)) return;
    this.runningNodes.add(node.id);
    let session: StepCodeSessionHandle | undefined;
    try {
      const view = this.repository.getView(node.workspaceId);
      session = await this.startSession(node.workspaceId, node);
      this.sessions.set(node.id, session);
      this.updateNode(node.workspaceId, node.id, {
        status: "running",
        stepSessionId: session.id,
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
      this.runningNodes.delete(node.id);
    }
  }

  private async startSession(workspaceId: Id, node: CanvasNode): Promise<StepCodeSessionHandle> {
    const view = this.repository.getView(workspaceId);
    return this.adapter.startSession({
      workspaceId,
      taskId: node.id,
      role: node.parentNodeId ? "child" : "main",
      cwd: resolveWorkspaceRoot(view.workspace.rootPath),
    });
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
    session: StepCodeSessionHandle,
    prompt: string,
    workspaceId: Id,
    nodeId: Id,
  ): Promise<string> {
    const events: StepCodeEvent[] = [];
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
      if (event.type === "message_end") {
        const message = event.payload.message;
        if (typeof message === "object" && message !== null && (message as { role?: unknown }).role === "assistant") {
          this.appendMessage(workspaceId, nodeId, this.message("assistant", assistantDisplayText(messageContent(message))));
        }
      }
      if (event.type === "tool_execution_start") {
        const toolName = typeof event.payload.toolName === "string" ? event.payload.toolName : "tool";
        this.appendMessage(workspaceId, nodeId, this.message("tool", `Running ${toolName}`, undefined, toolName));
      }
      if (event.type === "tool_execution_end") {
        const toolName = typeof event.payload.toolName === "string" ? event.payload.toolName : "tool";
        this.appendMessage(workspaceId, nodeId, this.message("tool", `${toolName} finished`, undefined, toolName));
      }
      if (event.type === "agent_settled") {
        clearTimeout(timer);
        unsubscribe();
        resolve(assistantText(events));
      }
      if (event.type === "session_failed") {
        clearTimeout(timer);
        unsubscribe();
        reject(new Error(`StepCode session failed: ${JSON.stringify(event.payload)}`));
      }
    });
    replaying = false;
    armTimeout();
    session.send({ type: "prompt", message: prompt }).catch((error) => {
      clearTimeout(timer);
      unsubscribe();
      reject(error);
    });
    return promise;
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

  private message(role: CanvasMessage["role"], content: string, timestamp = new Date().toISOString(), toolName?: string): CanvasMessage {
    return {
      id: createId("msg"),
      role,
      content,
      timestamp,
      ...(toolName ? { toolName } : {}),
    };
  }

  private appendMessage(workspaceId: Id, nodeId: Id, message: CanvasMessage): void {
    const node = this.getNode(workspaceId, nodeId);
    this.updateNode(workspaceId, nodeId, { messages: [...node.messages, message] }, "canvas.node_progress");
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
    eventType: "canvas.node_started" | "canvas.node_progress" | "canvas.node_completed" | "canvas.node_failed" | "canvas.node_stopped" | "canvas.node_renamed" | "canvas.node_archived" | "canvas.node_restored",
  ): CanvasNode {
    const current = this.getNode(workspaceId, nodeId);
    const node: CanvasNode = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.repository.appendEvent(workspaceId, eventType, { node });
    return node;
  }
}

function normalizeTitle(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_LENGTH);
}

function resolveWorkspaceRoot(rootPath: string): string {
  const expanded = rootPath.startsWith("~/") ? join(homedir(), rootPath.slice(2)) : rootPath;
  const absolute = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new Error(`Workspace root does not exist or is not a directory: ${absolute}`);
  }
  return absolute;
}

function messageContent(message: object): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block !== "object" || block === null) return "";
      return (block as { type?: unknown; text?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "";
    }).join("\n");
  }
  return "";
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

function assistantText(events: StepCodeEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== "message_end") continue;
    const message = event.payload.message;
    if (typeof message !== "object" || message === null) continue;
    if ((message as { role?: unknown }).role !== "assistant") continue;
    return messageContent(message);
  }
  return "";
}
