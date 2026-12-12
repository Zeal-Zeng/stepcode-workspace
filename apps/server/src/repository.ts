import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  CreateWorkspaceInput,
  Workspace,
  WorkspaceEvent,
  WorkspaceEventType,
  WorkspacePolicy,
  WorkspaceView,
  HarnessId,
} from "@step-workspace/contracts";
import { WORKSPACE_EVENT_SCHEMA_VERSION } from "@step-workspace/contracts";
import { notFound } from "./errors.ts";
import { createId } from "./ids.ts";

export interface EventMetadata {
  planVersionId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
}

export type WorkspaceEventListener = (event: WorkspaceEvent) => void;

interface StoredWorkspace {
  view: WorkspaceView;
  events: WorkspaceEvent[];
}

const defaultPolicy: WorkspacePolicy = {
  maxConcurrency: 4,
  maxTasks: 100,
  maxTokens: 1_000_000,
  allowedRoots: [],
  requireApprovalForHighRisk: true,
  allowExternalNetwork: false,
};

function emptyView(workspace: Workspace): WorkspaceView {
  return {
    workspace,
    goal: null,
    plan: null,
    tasks: [],
    dependencies: [],
    sessions: [],
    artifacts: [],
    contextPackets: [],
    decisions: [],
    issues: [],
    branches: [],
    humanInputs: [],
    canvasNodes: [],
    budget: {
      usedTokens: 0,
      limitTokens: workspace.policy.maxTokens,
      usedCostMicros: 0,
      runningSessions: 0,
      maxConcurrency: workspace.policy.maxConcurrency,
    },
    lastEventSequence: 0,
  };
}

export class InMemoryWorkspaceRepository {
  private readonly workspaces = new Map<string, StoredWorkspace>();
  private readonly listeners = new Set<WorkspaceEventListener>();

  constructor(private readonly filePath?: string) {
    if (this.filePath) this.load();
  }

  createWorkspace(input: CreateWorkspaceInput): WorkspaceView {
    const now = new Date().toISOString();
    const workspace: Workspace = {
      id: createId("ws"),
      name: input.name,
      rootPath: input.rootPath,
      status: "draft",
      autonomyLevel: input.autonomyLevel ?? "balanced",
      policy: { ...defaultPolicy, ...input.policy, allowedRoots: input.policy?.allowedRoots ?? [input.rootPath] },
      currentPlanVersionId: null,
      createdAt: now,
      updatedAt: now,
    };
    const stored: StoredWorkspace = { view: emptyView(workspace), events: [] };
    this.workspaces.set(workspace.id, stored);
    this.appendEvent(workspace.id, "workspace.created", { workspace });
    return this.getView(workspace.id);
  }

  getView(workspaceId: string): WorkspaceView {
    const stored = this.requireStored(workspaceId);
    return structuredClone(stored.view);
  }

  listWorkspaces(): WorkspaceView["workspace"][] {
    return [...this.workspaces.values()]
      .map(({ view }) => structuredClone(view.workspace))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getEvents(workspaceId: string, after = 0): WorkspaceEvent[] {
    const stored = this.requireStored(workspaceId);
    return structuredClone(stored.events.filter((event) => event.sequence > after));
  }

  appendEvent(
    workspaceId: string,
    type: WorkspaceEventType,
    payload: Record<string, unknown>,
    metadata: EventMetadata = {},
  ): WorkspaceEvent {
    const stored = this.requireStored(workspaceId);
    const sequence = stored.events.length + 1;
    const event: WorkspaceEvent = {
      id: createId("evt"),
      type,
      schemaVersion: WORKSPACE_EVENT_SCHEMA_VERSION,
      workspaceId,
      planVersionId: metadata.planVersionId ?? stored.view.workspace.currentPlanVersionId,
      taskId: metadata.taskId ?? null,
      sessionId: metadata.sessionId ?? null,
      runId: metadata.runId ?? null,
      sequence,
      timestamp: new Date().toISOString(),
      payload: structuredClone(payload),
    };
    const nextView = structuredClone(stored.view);
    this.project(nextView, { ...event, payload: structuredClone(event.payload) });
    const nextEvents = [...stored.events, event];
    this.persist(nextView, nextEvents);
    stored.view = nextView;
    stored.events = nextEvents;
    for (const listener of this.listeners) listener(structuredClone(event));
    return event;
  }

  subscribe(listener: WorkspaceEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private requireStored(workspaceId: string): StoredWorkspace {
    const stored = this.workspaces.get(workspaceId);
    if (!stored) throw notFound(`Unknown workspace ${workspaceId}`);
    return stored;
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as {
      version?: unknown;
      workspaces?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.workspaces)) {
      throw new Error(`Invalid workspace store: ${this.filePath}`);
    }
    for (const item of parsed.workspaces) {
      if (typeof item !== "object" || item === null) throw new Error("Invalid workspace store entry");
      const candidate = item as { view?: WorkspaceView; events?: WorkspaceEvent[] };
      const id = candidate.view?.workspace?.id;
      if (!id || !Array.isArray(candidate.events) || !candidate.view) throw new Error("Invalid workspace store entry");
      const stored = structuredClone(candidate) as StoredWorkspace;
      migrateCanvasNodes(stored.view);
      this.workspaces.set(id, stored);
    }
  }

  private persist(overrideView?: WorkspaceView, overrideEvents?: WorkspaceEvent[]): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const workspaces = [...this.workspaces.entries()].map(([id, stored]) => ({
      view: id === overrideView?.workspace.id ? overrideView : stored.view,
      events: id === overrideView?.workspace.id && overrideEvents ? overrideEvents : stored.events,
    }));
    const temporary = `${this.filePath}.tmp-${process.pid}`;
    writeFileSync(temporary, JSON.stringify({ version: 1, workspaces }, null, 2), { mode: 0o600 });
    renameSync(temporary, this.filePath);
  }

  private project(view: WorkspaceView, event: WorkspaceEvent): void {
    const payload = event.payload;
    const now = event.timestamp;
    switch (event.type) {
      case "workspace.created":
        view.workspace = payload.workspace as Workspace;
        view.lastEventSequence = event.sequence;
        return;
      case "workspace.state_changed": {
        const state = payload as { from: Workspace["status"]; to: Workspace["status"]; reason: string | null };
        view.workspace.status = state.to;
        view.workspace.updatedAt = now;
        if (state.reason === "reset" || state.reason === "restart") {
          if (state.reason === "reset") view.goal = null;
          view.plan = null;
          view.tasks = [];
          view.dependencies = [];
          view.sessions = [];
          view.artifacts = [];
          view.contextPackets = [];
          view.decisions = [];
          view.issues = [];
          view.branches = [];
          view.humanInputs = [];
          view.canvasNodes = [];
          view.workspace.currentPlanVersionId = null;
          view.budget.usedTokens = 0;
          view.budget.usedCostMicros = 0;
          view.budget.runningSessions = 0;
        }
        break;
      }
      case "goal.updated":
        view.goal = payload.goal as WorkspaceView["goal"];
        break;
      case "plan.created":
      case "plan.replanned": {
        const plan = payload.plan as NonNullable<WorkspaceView["plan"]>;
        view.plan = plan;
        view.workspace.currentPlanVersionId = plan.id;
        for (const task of view.tasks) {
          if (plan.taskIds.includes(task.id)) task.planVersionId = plan.id;
        }
        const dependencies = (payload.dependencies ?? []) as WorkspaceView["dependencies"];
        for (const dependency of dependencies) {
          if (!view.dependencies.some((candidate) => candidate.id === dependency.id)) view.dependencies.push(dependency);
        }
        break;
      }
      case "task.created": {
        const task = payload.task as WorkspaceView["tasks"][number];
        if (!view.tasks.some((candidate) => candidate.id === task.id)) view.tasks.push(task);
        const dependencies = [
          ...((payload.dependencies ?? []) as WorkspaceView["dependencies"]),
          ...(payload.dependency ? [payload.dependency as WorkspaceView["dependencies"][number]] : []),
        ];
        for (const dependency of dependencies) {
          if (!view.dependencies.some((candidate) => candidate.id === dependency.id)) {
            view.dependencies.push(dependency);
          }
        }
        break;
      }
      case "task.state_changed": {
        const task = view.tasks.find((candidate) => candidate.id === event.taskId);
        const state = payload as { from: string; to: WorkspaceView["tasks"][number]["status"]; reason: string | null; progress?: number };
        if (task) {
          task.status = state.to;
          task.waitingReason = state.to === "waiting" ? (state.reason as WorkspaceView["tasks"][number]["waitingReason"]) : null;
          task.health = state.to === "waiting" ? "blocked" : state.to === "failed" ? "failed" : "on_track";
          if (state.progress !== undefined) task.progress = state.progress;
          task.version += 1;
          task.updatedAt = now;
          task.currentSessionId = null;
        }
        break;
      }
      case "task.health_changed": {
        const task = view.tasks.find((candidate) => candidate.id === event.taskId);
        const health = payload as { from: string; to: WorkspaceView["tasks"][number]["health"]; reason: string | null };
        if (task) {
          task.health = health.to;
          task.version += 1;
          task.updatedAt = now;
        }
        break;
      }
      case "session.started":
      case "session.settled":
      case "session.failed": {
        const session = payload.session as WorkspaceView["sessions"][number];
        const index = view.sessions.findIndex((candidate) => candidate.id === session.id);
        if (index >= 0) view.sessions[index] = session;
        else view.sessions.push(session);
        const task = view.tasks.find((candidate) => candidate.id === session.taskId);
        if (task && ["starting", "ready", "running"].includes(session.status)) task.currentSessionId = session.id;
        if (task && task.currentSessionId === session.id && !["starting", "ready", "running"].includes(session.status)) {
          task.currentSessionId = null;
        }
        view.budget.runningSessions = view.sessions.filter((candidate) => ["starting", "ready", "running"].includes(candidate.status)).length;
        break;
      }
      case "session.progress": {
        const session = view.sessions.find((candidate) => candidate.id === event.sessionId);
        if (session) session.lastEventSequence = event.sequence;
        break;
      }
      case "artifact.created":
      case "artifact.versioned": {
        const artifact = payload.artifact as WorkspaceView["artifacts"][number];
        view.artifacts.push(artifact);
        const producer = view.tasks.find((task) => task.id === artifact.producerTaskId);
        if (producer && !producer.artifactIds.includes(artifact.id)) producer.artifactIds.push(artifact.id);
        break;
      }
      case "issue.created":
        view.issues.push(payload.issue as WorkspaceView["issues"][number]);
        break;
      case "issue.resolved": {
        const issue = payload.issue as WorkspaceView["issues"][number];
        const index = view.issues.findIndex((candidate) => candidate.id === issue.id);
        if (index >= 0) view.issues[index] = issue;
        break;
      }
      case "branch.created":
        view.branches.push(payload.branch as WorkspaceView["branches"][number]);
        break;
      case "branch.merged": {
        const branch = payload.branch as WorkspaceView["branches"][number];
        const index = view.branches.findIndex((candidate) => candidate.id === branch.id);
        if (index >= 0) view.branches[index] = branch;
        break;
      }
      case "context.created":
      case "context.updated": {
        const packet = payload.contextPacket as WorkspaceView["contextPackets"][number];
        const index = view.contextPackets.findIndex((candidate) => candidate.id === packet.id);
        if (index >= 0) view.contextPackets[index] = packet;
        else view.contextPackets.push(packet);
        const task = view.tasks.find((candidate) => candidate.id === packet.taskId);
        if (task) task.contextPacketId = packet.id;
        break;
      }
      case "decision.recorded":
        view.decisions.push(payload.decision as WorkspaceView["decisions"][number]);
        break;
      case "human_input.requested":
        view.humanInputs.push(payload.request as WorkspaceView["humanInputs"][number]);
        break;
      case "human_input.answered": {
        const request = payload.request as WorkspaceView["humanInputs"][number];
        const index = view.humanInputs.findIndex((candidate) => candidate.id === request.id);
        if (index >= 0) view.humanInputs[index] = request;
        if (payload.decision) view.decisions.push(payload.decision as WorkspaceView["decisions"][number]);
        break;
      }
      case "workspace.completed":
        view.workspace.status = "completed";
        view.workspace.updatedAt = now;
        break;
      case "canvas.node_created":
      case "canvas.node_started":
      case "canvas.node_progress":
      case "canvas.node_completed":
      case "canvas.node_failed":
      case "canvas.node_stopped":
      case "canvas.node_renamed":
      case "canvas.node_model_changed":
      case "canvas.node_archived":
      case "canvas.node_restored": {
        const node = payload.node as WorkspaceView["canvasNodes"][number];
        const index = view.canvasNodes.findIndex((candidate) => candidate.id === node.id);
        if (index >= 0) view.canvasNodes[index] = node;
        else view.canvasNodes.push(node);
        break;
      }
      default:
        break;
    }
    view.workspace.updatedAt = now;
    view.lastEventSequence = event.sequence;
  }
}

/**
 * Canvas nodes written before the harness split carry `stepSessionId` and no
 * `harness`; those runs were StepCode, so map them onto the generic fields.
 */
function migrateCanvasNodes(view: WorkspaceView): void {
  for (const node of view.canvasNodes) {
    const legacy = node as typeof node & { stepSessionId?: string | null };
    node.harness = node.harness ?? (node.origin?.provider === "opencode" ? "opencode" : "stepcode");
    if (node.harnessSessionId === undefined) node.harnessSessionId = legacy.stepSessionId ?? null;
    delete legacy.stepSessionId;
  }
}
