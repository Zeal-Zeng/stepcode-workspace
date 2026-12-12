import { WORKSPACE_EVENT_SCHEMA_VERSION } from "@step-workspace/contracts";
import {
  canvasNodeSchema,
  MAX_EVENTS,
  workspaceEventSchema,
  workspaceViewSchema,
  type OpencodeCanvasNode,
  type OpencodeWorkspaceEvent,
  type OpencodeWorkspaceEventType,
  type OpencodeWorkspaceView,
} from "./rpc.ts";

export interface StoragePort {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  scan(options: { prefix: string; limit?: number; after?: string }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }>; next?: string }>;
}

export interface StoredWorkspace {
  view: OpencodeWorkspaceView;
  events: OpencodeWorkspaceEvent[];
}

export class WorkspaceFailure extends Error {
  constructor(readonly type: "not_found" | "invalid_input" | "conflict", message: string) {
    super(message);
    this.name = "WorkspaceFailure";
  }
}

export function makeID(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

const DEFAULT_POLICY = {
  maxConcurrency: 4,
  maxTasks: 100,
  maxTokens: 1_000_000,
  requireApprovalForHighRisk: true,
  allowExternalNetwork: false,
};

export function createEmptyView(name: string, rootPath: string, autonomyLevel: "conservative" | "balanced" | "autonomous" = "balanced"): OpencodeWorkspaceView {
  const now = new Date().toISOString();
  return {
    workspace: {
      id: makeID("ws"),
      name,
      rootPath,
      status: "draft",
      autonomyLevel,
      policy: { ...DEFAULT_POLICY, allowedRoots: [rootPath] },
      currentPlanVersionId: null,
      createdAt: now,
      updatedAt: now,
    },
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
      limitTokens: DEFAULT_POLICY.maxTokens,
      usedCostMicros: 0,
      runningSessions: 0,
      maxConcurrency: DEFAULT_POLICY.maxConcurrency,
    },
    lastEventSequence: 0,
  };
}

export function recalculateBudget(view: OpencodeWorkspaceView): void {
  const running = view.canvasNodes.filter((node) => node.status === "running" || node.status === "starting");
  view.budget.runningSessions = running.length;
  if (running.length > 0) view.workspace.status = "running";
  else if (view.workspace.status === "running") view.workspace.status = "draft";
}

export class WorkspaceStore {
  private readonly states = new Map<string, StoredWorkspace>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: StoragePort) {}

  async load(): Promise<void> {
    let cursor: string | undefined;
    do {
      const page = await this.storage.scan({ prefix: "workspace:", limit: 100, ...(cursor ? { after: cursor } : {}) });
      for (const entry of page.entries) {
        const stored = entry.value as { view?: unknown; events?: unknown } | null;
        const parsed = workspaceViewSchema.safeParse(stored?.view);
        if (!parsed.success) throw new Error(`Invalid stored workspace ${entry.key}`);
        const events = workspaceEventSchema.array().max(MAX_EVENTS).safeParse(stored?.events ?? []);
        if (!events.success) throw new Error(`Invalid stored events for ${entry.key}`);
        const id = parsed.data.workspace.id;
        this.states.set(id, { view: structuredClone(parsed.data), events: structuredClone(events.data) });
      }
      cursor = page.next;
    } while (cursor);
  }

  list(directory?: string): OpencodeWorkspaceView["workspace"][] {
    return [...this.states.values()]
      .map(({ view }) => view.workspace)
      .filter((workspace) => !directory || workspace.rootPath === directory)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((workspace) => structuredClone(workspace));
  }

  get(id: string): OpencodeWorkspaceView {
    return structuredClone(this.require(id).view);
  }

  has(id: string): boolean {
    return this.states.has(id);
  }

  require(id: string): StoredWorkspace {
    const state = this.states.get(id);
    if (!state) throw new WorkspaceFailure("not_found", `Unknown workspace ${id}`);
    return state;
  }

  node(workspaceId: string, nodeId: string): OpencodeCanvasNode {
    const node = this.require(workspaceId).view.canvasNodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw new WorkspaceFailure("not_found", `Session node ${nodeId} not found`);
    return node;
  }

  bySession(workspaceId: string, sessionId: string): OpencodeCanvasNode | undefined {
    return this.require(workspaceId).view.canvasNodes.find((node) => node.harnessSessionId === sessionId);
  }

  async create(view: OpencodeWorkspaceView): Promise<OpencodeWorkspaceView> {
    const run = this.queue.then(async () => {
      if (this.states.has(view.workspace.id)) throw new WorkspaceFailure("conflict", "Workspace already exists");
      const state: StoredWorkspace = { view: structuredClone(view), events: [] };
      this.states.set(view.workspace.id, state);
      this.append(state, "workspace.created", { workspace: view.workspace });
      await this.storage.set(`workspace:${view.workspace.id}`, state);
    });
    this.queue = run.catch(() => undefined);
    await run;
    return this.get(view.workspace.id);
  }

  async mutate<T>(id: string, action: (state: StoredWorkspace) => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const state = this.require(id);
      const result = await action(state);
      state.view.lastEventSequence = state.events.at(-1)?.sequence ?? state.view.lastEventSequence;
      recalculateBudget(state.view);
      await this.storage.set(`workspace:${id}`, { view: state.view, events: state.events });
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  append(state: StoredWorkspace, type: OpencodeWorkspaceEventType, payload: Record<string, unknown>, sessionId: string | null = null): OpencodeWorkspaceEvent {
    const sequence = state.view.lastEventSequence + 1;
    const event: OpencodeWorkspaceEvent = {
      id: makeID("evt"),
      type,
      schemaVersion: WORKSPACE_EVENT_SCHEMA_VERSION,
      workspaceId: state.view.workspace.id,
      planVersionId: null,
      taskId: null,
      sessionId,
      runId: null,
      sequence,
      timestamp: new Date().toISOString(),
      payload: structuredClone(payload),
    };
    state.events.push(event);
    state.events = state.events.slice(-MAX_EVENTS);
    state.view.lastEventSequence = sequence;
    state.view.workspace.updatedAt = event.timestamp;
    return event;
  }

  upsertNode(state: StoredWorkspace, node: OpencodeCanvasNode, type: OpencodeWorkspaceEventType): OpencodeWorkspaceEvent {
    const parsed = canvasNodeSchema.parse(node);
    const index = state.view.canvasNodes.findIndex((candidate) => candidate.id === parsed.id);
    if (index === -1) state.view.canvasNodes.push(parsed);
    else state.view.canvasNodes[index] = parsed;
    return this.append(state, type, { node: parsed }, parsed.harnessSessionId);
  }

  events(id: string, after: number): { events: OpencodeWorkspaceEvent[]; lastSequence: number } {
    const state = this.require(id);
    return {
      events: structuredClone(state.events.filter((event) => event.sequence > after)),
      lastSequence: state.view.lastEventSequence,
    };
  }

  all(): StoredWorkspace[] {
    return [...this.states.values()];
  }
}
