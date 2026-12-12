import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { HarnessId } from "@step-workspace/contracts";
import {
  canvasNodeSchema,
  nativeParentID,
  nodeStatus,
  type NativeMessage,
  type NativeSession,
  type OpencodeCanvasNode,
  type OpencodeExternalSession,
  type OpencodeWorkspaceEvent,
  type OpencodeWorkspaceView,
  type SessionPort,
} from "./rpc.ts";
import { createEmptyView, makeID, WorkspaceFailure, WorkspaceStore } from "./store.ts";

export type EventSink = (workspaceId: string, event: OpencodeWorkspaceEvent) => Promise<void>;

const MAX_MESSAGES = 100;
const MAX_NODES = 50;

function iso(value: number | undefined): string {
  return new Date(value ?? Date.now()).toISOString();
}

function textOf(message: NativeMessage): string {
  if (typeof message.text === "string") return message.text;
  return (message.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function toolMessages(message: NativeMessage): OpencodeCanvasNode["messages"] {
  if (message.type !== "assistant") return [];
  return (message.content ?? [])
    .filter((part) => part.type === "tool")
    .map((part, index) => {
      const toolName = part.tool ?? part.name;
      const state = part.state;
      const status = state?.status;
      const toolStatus = status === "streaming" ? "pending"
        : status === "pending" || status === "running" || status === "completed" || status === "error"
          ? status
          : undefined;
      const output = nativeToolOutput(state?.content);
      const error = status === "error" ? nativeErrorText(state?.error) : undefined;
      const exitCode = nativeExitCode(state?.metadata);
      const suffix = exitCode !== undefined ? ` · 退出码 ${exitCode}` : "";
      const content = status === "error"
        ? `工具 ${toolName ?? "unknown"} 执行失败${suffix}`
        : status === "completed"
          ? `工具 ${toolName ?? "unknown"} 已完成${suffix}`
          : `执行 ${toolName ?? "unknown"}`;
      return {
        id: `${message.id}:${part.callID ?? toolName ?? index}`,
        role: "tool" as const,
        ...(toolName ? { toolName } : {}),
        ...(part.callID ? { toolCallId: part.callID } : {}),
        ...(toolStatus ? { toolStatus } : {}),
        ...(state?.input !== undefined ? { toolInput: state.input } : {}),
        ...(output !== undefined ? { toolOutput: output } : {}),
        ...(error ? { toolError: error } : {}),
        ...(exitCode !== undefined ? { toolExitCode: exitCode } : {}),
        content,
        timestamp: iso(message.time?.completed ?? message.time?.created),
      };
    });
}

export function canvasMessages(messages: readonly NativeMessage[]): OpencodeCanvasNode["messages"] {
  const result: OpencodeCanvasNode["messages"] = [];
  for (const message of messages) {
    const text = textOf(message);
    if (message.type === "user" || message.type === "assistant") {
      if (text) result.push({ id: message.id, role: message.type, content: text, timestamp: iso(message.time?.created) });
      result.push(...toolMessages(message));
    }
  }
  return result.slice(-MAX_MESSAGES);
}

function nativeToolOutput(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.map((item) => {
    if (typeof item !== "object" || item === null || !("text" in item) || typeof item.text !== "string") return "";
    return item.text;
  }).filter(Boolean).join("\n");
}

function nativeErrorText(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  for (const key of ["message", "data"] as const) {
    const value = record[key];
    if (typeof value === "string") return value;
    if (typeof value === "object" && value !== null && "message" in value && typeof value.message === "string") return value.message;
  }
  return "name" in error && typeof error.name === "string" ? error.name : undefined;
}

function nativeExitCode(metadata: unknown): number | undefined {
  if (typeof metadata !== "object" || metadata === null || !("exit" in metadata)) return undefined;
  const exit = metadata.exit;
  if (typeof exit === "number" && Number.isFinite(exit)) return exit;
  if (typeof exit === "string" && /^-?\d+$/.test(exit)) return Number(exit);
  return undefined;
}

export function sessionSummary(messages: readonly NativeMessage[]): string {
  const assistants = messages.filter((message) => message.type === "assistant" && textOf(message));
  const last = assistants.at(-1);
  return last ? textOf(last).slice(0, 4000) : "";
}

export function sessionPrompt(messages: readonly NativeMessage[]): string {
  const user = messages.find((message) => message.type === "user" && textOf(message));
  return (user ? textOf(user) : "").replace(/<workspace-handoff[\s\S]*?<\/workspace-handoff>\s*/i, "").trim();
}

function nodeFromSession(workspaceId: string, session: NativeSession, messages: readonly NativeMessage[], previous?: OpencodeCanvasNode): OpencodeCanvasNode {
  const now = iso(session.time.updated);
  const summary = sessionSummary(messages);
  const nativeTitle = session.title?.trim();
  const preserveTitle = previous?.titleSource === "user" || previous?.titleSource === "import";
  return canvasNodeSchema.parse({
    id: previous?.id ?? makeID("node"),
    workspaceId,
    parentNodeId: previous?.parentNodeId ?? null,
    title: preserveTitle ? previous.title : nativeTitle || sessionPrompt(messages).split("\n")[0]?.slice(0, 80) || previous?.title || "未命名会话",
    titleSource: previous?.titleSource ?? "import",
    prompt: previous?.prompt || sessionPrompt(messages) || nativeTitle || "",
    status: nodeStatus(session),
    harness: "opencode",
    harnessSessionId: session.id,
    summary: summary || previous?.summary || "",
    handoffSummary: previous?.handoffSummary || summary,
    messages: canvasMessages(messages),
    error: session.outcome === "failed" ? "OpenCode 会话执行失败" : null,
    origin: previous?.origin ?? { provider: "opencode", sessionId: session.id, cwd: session.location?.directory ?? "" },
    archivedAt: previous?.archivedAt ?? null,
    createdAt: previous?.createdAt ?? iso(session.time.created),
    updatedAt: now,
  });
}

function eventTypeForStatus(status: OpencodeCanvasNode["status"]): "canvas.node_started" | "canvas.node_completed" | "canvas.node_failed" | "canvas.node_stopped" {
  if (status === "running" || status === "starting") return "canvas.node_started";
  if (status === "failed") return "canvas.node_failed";
  if (status === "stopped") return "canvas.node_stopped";
  return "canvas.node_completed";
}

export class WorkspaceRuntime {
  constructor(
    readonly store: WorkspaceStore,
    private readonly sessions: SessionPort,
    private readonly emit: EventSink,
  ) {}

  async createWorkspace(input: { name: string; rootPath: string; autonomyLevel?: "conservative" | "balanced" | "autonomous" }): Promise<OpencodeWorkspaceView> {
    const expanded = input.rootPath.startsWith("~/") ? resolve(process.env.HOME ?? "", input.rootPath.slice(2)) : input.rootPath;
    if (!isAbsolute(expanded)) throw new WorkspaceFailure("invalid_input", "Workspace root must be an absolute path");
    if (!existsSync(expanded) || !statSync(expanded).isDirectory()) throw new WorkspaceFailure("invalid_input", `Workspace root is not a directory: ${expanded}`);
    const view = createEmptyView(input.name.trim(), resolve(expanded), input.autonomyLevel);
    await this.store.create(view);
    const event = this.store.events(view.workspace.id, 0).events[0]!;
    await this.emit(view.workspace.id, event);
    return this.store.get(view.workspace.id);
  }

  async createNode(input: { workspaceId: string; prompt: string; parentNodeId?: string; harness?: HarnessId }): Promise<OpencodeCanvasNode> {
    if (input.harness && input.harness !== "opencode") {
      throw new WorkspaceFailure("invalid_input", "OpenCode plugin mode only supports the opencode harness");
    }
    const result = await this.store.mutate(input.workspaceId, async (state) => {
      if (state.view.canvasNodes.length >= MAX_NODES) throw new WorkspaceFailure("conflict", "Workspace session limit reached (50)");
      const parent = input.parentNodeId ? state.view.canvasNodes.find((node) => node.id === input.parentNodeId) : undefined;
      if (input.parentNodeId && !parent) throw new WorkspaceFailure("not_found", "Parent session not found");
      if (parent?.archivedAt) throw new WorkspaceFailure("conflict", "Restore the archived parent before deriving a child");
      if (parent && (parent.status === "running" || parent.status === "starting")) {
        throw new WorkspaceFailure("conflict", "Wait for the parent session to finish before creating a manual child session");
      }
      const title = input.prompt.split("\n")[0]!.slice(0, 80);
      const session = await this.sessions.create({
        title,
        ...(parent?.harnessSessionId ? { parentID: parent.harnessSessionId } : {}),
        location: { directory: state.view.workspace.rootPath },
        metadata: { stepWorkspace: { workspaceId: state.view.workspace.id } },
      });
      const now = new Date().toISOString();
      const node = canvasNodeSchema.parse({
        id: makeID("node"),
        workspaceId: input.workspaceId,
        parentNodeId: parent?.id ?? null,
        title,
        titleSource: "prompt",
        prompt: input.prompt,
        status: "starting",
        harness: "opencode",
        harnessSessionId: session.id,
        summary: "",
        handoffSummary: parent ? this.handoff(parent) : "",
        messages: [{ id: makeID("msg"), role: "user", content: input.prompt, timestamp: now }],
        error: null,
        origin: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      const events: OpencodeWorkspaceEvent[] = [this.store.upsertNode(state, node, "canvas.node_created")];
      try {
        await this.sessions.prompt({
          sessionID: session.id,
          text: parent ? `${node.handoffSummary}\n\n${input.prompt}` : input.prompt,
          delivery: "steer",
          metadata: { stepWorkspace: { workspaceId: input.workspaceId, nodeId: node.id } },
        });
        node.status = "running";
        node.updatedAt = new Date().toISOString();
        events.push(this.store.upsertNode(state, node, "canvas.node_started"));
      } catch (cause) {
        node.status = "failed";
        node.error = cause instanceof Error ? cause.message : "无法启动 OpenCode 会话";
        node.updatedAt = new Date().toISOString();
        events.push(this.store.upsertNode(state, node, "canvas.node_failed"));
      }
      return { node: structuredClone(node), events };
    });
    for (const event of result.events) await this.emit(input.workspaceId, event);
    return result.node;
  }

  async sendNodeMessage(input: { workspaceId: string; nodeId: string; message: string }): Promise<OpencodeCanvasNode> {
    const result = await this.store.mutate(input.workspaceId, async (state) => {
      const node = state.view.canvasNodes.find((candidate) => candidate.id === input.nodeId);
      if (!node) throw new WorkspaceFailure("not_found", "Session node not found");
      if (!node.harnessSessionId) throw new WorkspaceFailure("conflict", "This node has no live OpenCode session");
      if (node.archivedAt) throw new WorkspaceFailure("conflict", "Restore the archived session before continuing it");
      if (node.status === "running" || node.status === "starting") throw new WorkspaceFailure("conflict", "Session is still running");
      try {
        await this.sessions.prompt({ sessionID: node.harnessSessionId, text: input.message, delivery: "steer" });
        node.messages.push({ id: makeID("msg"), role: "user", content: input.message, timestamp: new Date().toISOString() });
        node.messages = node.messages.slice(-MAX_MESSAGES);
        node.status = "running";
        node.error = null;
        node.updatedAt = new Date().toISOString();
        const event = this.store.upsertNode(state, node, "canvas.node_started");
        return { node: structuredClone(node), events: [event] };
      } catch (cause) {
        throw new WorkspaceFailure("conflict", cause instanceof Error ? cause.message : "无法发送消息");
      }
    });
    for (const event of result.events) await this.emit(input.workspaceId, event);
    return result.node;
  }

  async stopNode(input: { workspaceId: string; nodeId: string }): Promise<OpencodeCanvasNode> {
    const result = await this.store.mutate(input.workspaceId, async (state) => {
      const node = state.view.canvasNodes.find((candidate) => candidate.id === input.nodeId);
      if (!node) throw new WorkspaceFailure("not_found", "Session node not found");
      if (!node.harnessSessionId) throw new WorkspaceFailure("conflict", "This node has no live OpenCode session");
      await this.sessions.interrupt({ sessionID: node.harnessSessionId, resume: false });
      node.status = "stopped";
      node.error = null;
      node.updatedAt = new Date().toISOString();
      const event = this.store.upsertNode(state, node, "canvas.node_stopped");
      return { node: structuredClone(node), events: [event] };
    });
    for (const event of result.events) await this.emit(input.workspaceId, event);
    return result.node;
  }

  async setNodeArchived(input: { workspaceId: string; nodeId: string; archived: boolean }): Promise<OpencodeCanvasNode> {
    const result = await this.store.mutate(input.workspaceId, async (state) => {
      const node = state.view.canvasNodes.find((candidate) => candidate.id === input.nodeId);
      if (!node) throw new WorkspaceFailure("not_found", "Session node not found");
      if (Boolean(node.archivedAt) === input.archived) return { node: structuredClone(node), events: [] };
      if (input.archived) {
        const subtree = new Set([node.id]);
        for (let grew = true; grew;) {
          grew = false;
          for (const candidate of state.view.canvasNodes) {
            if (candidate.parentNodeId && subtree.has(candidate.parentNodeId) && !subtree.has(candidate.id)) {
              subtree.add(candidate.id);
              grew = true;
            }
          }
        }
        if (state.view.canvasNodes.some((candidate) => subtree.has(candidate.id) && (candidate.status === "running" || candidate.status === "starting"))) {
          throw new WorkspaceFailure("conflict", "Stop running sessions in this subtree before archiving");
        }
      }
      node.archivedAt = input.archived ? new Date().toISOString() : null;
      node.updatedAt = new Date().toISOString();
      const event = this.store.upsertNode(state, node, input.archived ? "canvas.node_archived" : "canvas.node_restored");
      return { node: structuredClone(node), events: [event] };
    });
    for (const event of result.events) await this.emit(input.workspaceId, event);
    return result.node;
  }

  async renameNode(input: { workspaceId: string; nodeId: string; title: string }): Promise<OpencodeCanvasNode> {
    const result = await this.store.mutate(input.workspaceId, async (state) => {
      const node = state.view.canvasNodes.find((candidate) => candidate.id === input.nodeId);
      if (!node) throw new WorkspaceFailure("not_found", "Session node not found");
      if (node.harnessSessionId) await this.sessions.update({ sessionID: node.harnessSessionId, title: input.title });
      node.title = input.title;
      node.titleSource = "user";
      node.updatedAt = new Date().toISOString();
      const event = this.store.upsertNode(state, node, "canvas.node_renamed");
      return { node: structuredClone(node), events: [event] };
    });
    for (const event of result.events) await this.emit(input.workspaceId, event);
    return result.node;
  }

  async listExternalSessions(input: { workspaceId: string; provider?: "claude-code" | "opencode" }): Promise<OpencodeExternalSession[]> {
    const view = this.store.get(input.workspaceId);
    if (input.provider === "claude-code") return [];
    const sessions: NativeSession[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.sessions.list({ directory: view.workspace.rootPath, limit: 100, ...(cursor ? { cursor } : {}) });
      sessions.push(...page.data);
      cursor = page.cursor.next ?? undefined;
      if (sessions.length >= 200) break;
    } while (cursor);
    const result = new Array<OpencodeExternalSession>(sessions.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(8, sessions.length) }, async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= sessions.length) return;
        const session = sessions[index]!;
        let messages: readonly NativeMessage[] = [];
        try {
          messages = await this.sessions.messages({ sessionID: session.id });
        } catch {
          // A session can disappear between listing and reading its history.
        }
        result[index] = {
          provider: "opencode" as const,
          id: session.id,
          title: session.title || "未命名会话",
          cwd: session.location?.directory ?? view.workspace.rootPath,
          createdAt: iso(session.time.created),
          updatedAt: iso(session.time.updated),
          messageCount: messages.length,
          preview: (sessionSummary(messages) || sessionPrompt(messages) || session.title || "OpenCode 会话").slice(0, 240),
        };
      }
    });
    await Promise.all(workers);
    return result;
  }

  async importExternalSessions(input: { workspaceId: string; sessions: Array<{ provider: "claude-code" | "opencode"; id: string }> }): Promise<{ nodes: OpencodeCanvasNode[]; skipped: number }> {
    if (input.sessions.some((session) => session.provider !== "opencode")) {
      throw new WorkspaceFailure("invalid_input", "Claude Code import is not available in OpenCode plugin mode");
    }
    const result = await this.store.mutate(input.workspaceId, async (state) => {
      const existing = new Set(state.view.canvasNodes.map((node) => node.harnessSessionId).filter(Boolean));
      const seen = new Set<string>();
      const selected = input.sessions.filter((session) => {
        if (existing.has(session.id) || seen.has(session.id)) return false;
        seen.add(session.id);
        return true;
      });
      if (state.view.canvasNodes.length + selected.length > MAX_NODES) throw new WorkspaceFailure("conflict", "Workspace session limit reached (50)");
      const imported: OpencodeCanvasNode[] = [];
      const events: OpencodeWorkspaceEvent[] = [];
      for (const item of selected) {
        const session = await this.sessions.get({ sessionID: item.id });
        const messages = await this.sessions.messages({ sessionID: item.id });
        const node = nodeFromSession(input.workspaceId, session, messages);
        node.titleSource = "import";
        imported.push(node);
      }
      const bySession = new Map(state.view.canvasNodes.map((node) => [node.harnessSessionId, node.id]));
      for (const node of imported) bySession.set(node.harnessSessionId, node.id);
      for (const node of imported) {
        const session = await this.sessions.get({ sessionID: node.harnessSessionId! });
        node.parentNodeId = bySession.get(nativeParentID(session) ?? "") ?? null;
        events.push(this.store.upsertNode(state, node, "canvas.node_created"));
      }
      return { nodes: structuredClone(imported), skipped: input.sessions.length - selected.length, events };
    });
    for (const event of result.events) await this.emit(input.workspaceId, event);
    return { nodes: result.nodes, skipped: result.skipped };
  }

  /** Re-read mapped native sessions and discover newly spawned Courier/subagent children. */
  async syncWorkspace(workspaceId: string): Promise<void> {
    const result = await this.store.mutate(workspaceId, async (state) => {
      const events: OpencodeWorkspaceEvent[] = [];
      const native = await this.sessions.list({ directory: state.view.workspace.rootPath, limit: 100 });
      const bySession = new Map(state.view.canvasNodes.map((node) => [node.harnessSessionId, node]));
      for (const session of native.data) {
        const parentSessionID = nativeParentID(session);
        const parent = parentSessionID ? bySession.get(parentSessionID) : undefined;
        let node = bySession.get(session.id);
        if (!node && parent) {
          const messages = await this.sessions.messages({ sessionID: session.id });
          node = nodeFromSession(workspaceId, session, messages);
          node.parentNodeId = parent.id;
          node.origin = { provider: "opencode", sessionId: session.id, cwd: state.view.workspace.rootPath };
          bySession.set(session.id, node);
          events.push(this.store.upsertNode(state, node, "canvas.node_created"));
        }
      }
      for (const node of state.view.canvasNodes) {
        if (!node.harnessSessionId || node.archivedAt) continue;
        const session = await this.sessions.get({ sessionID: node.harnessSessionId });
        const messages = await this.sessions.messages({ sessionID: node.harnessSessionId });
        const next = nodeFromSession(workspaceId, session, messages, node);
        next.parentNodeId = node.parentNodeId;
        if (JSON.stringify(next) === JSON.stringify(node)) continue;
        const type = next.status !== node.status ? eventTypeForStatus(next.status) : "canvas.node_progress";
        events.push(this.store.upsertNode(state, next, type));
      }
      return events;
    });
    for (const event of result) await this.emit(workspaceId, event);
  }

  async syncAll(): Promise<void> {
    for (const state of this.store.all()) {
      await this.syncWorkspace(state.view.workspace.id).catch(() => undefined);
    }
  }

  private handoff(parent: OpencodeCanvasNode): string {
    const content = parent.summary || parent.title;
    return `<workspace-handoff source="parent-session" session="${parent.harnessSessionId ?? parent.id}">\n${content}\n</workspace-handoff>`;
  }
}
