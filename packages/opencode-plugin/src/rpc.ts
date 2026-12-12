import { z } from "zod";
import { Rpc } from "@opencode/plugin/rpc";
import type { CanvasNodeStatus } from "@step-workspace/contracts";
import { WORKSPACE_EVENT_SCHEMA_VERSION } from "@step-workspace/contracts";

export const WORKSPACE_PLUGIN_ID = "step-workspace";
export const MAX_EVENTS = 200;

const id = z.string().min(1);
const iso = z.string().datetime();
const canvasStatus = z.enum(["starting", "running", "completed", "failed", "stopped"]);

export const canvasNodeSchema = z.object({
  id,
  workspaceId: id,
  parentNodeId: id.nullable(),
  title: z.string(),
  titleSource: z.enum(["prompt", "import", "agent", "user"]).default("prompt"),
  prompt: z.string(),
  status: canvasStatus,
  harness: z.literal("opencode"),
  harnessSessionId: id.nullable(),
  summary: z.string(),
  handoffSummary: z.string(),
  messages: z.array(z.object({
    id,
    role: z.enum(["user", "assistant", "tool"]),
    content: z.string(),
    timestamp: iso,
    toolName: z.string().exactOptional(),
    toolCallId: z.string().exactOptional(),
    toolStatus: z.enum(["pending", "running", "completed", "error"]).exactOptional(),
    toolInput: z.unknown().exactOptional(),
    toolOutput: z.string().exactOptional(),
    toolError: z.string().exactOptional(),
    toolExitCode: z.number().exactOptional(),
  })),
  error: z.string().nullable(),
  origin: z.object({
    provider: z.literal("opencode"),
    sessionId: id,
    cwd: z.string(),
  }).nullable(),
  archivedAt: iso.nullable(),
  createdAt: iso,
  updatedAt: iso,
});

export type OpencodeCanvasNode = z.infer<typeof canvasNodeSchema>;

const workspaceSchema = z.object({
  id,
  name: z.string(),
  rootPath: z.string(),
  status: z.enum(["draft", "planning", "running", "paused", "waiting_for_human", "reviewing", "completed", "failed", "canceled"]),
  autonomyLevel: z.enum(["conservative", "balanced", "autonomous"]),
  policy: z.object({
    maxConcurrency: z.number().int().positive(),
    maxTasks: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    allowedRoots: z.array(z.string()),
    requireApprovalForHighRisk: z.boolean(),
    allowExternalNetwork: z.boolean(),
  }),
  currentPlanVersionId: id.nullable(),
  createdAt: iso,
  updatedAt: iso,
});

/** The plugin owns session/canvas state only; planning collections stay empty. */
export const workspaceViewSchema = z.object({
  workspace: workspaceSchema,
  goal: z.null(),
  plan: z.null(),
  tasks: z.array(z.never()),
  dependencies: z.array(z.never()),
  sessions: z.array(z.never()),
  artifacts: z.array(z.never()),
  contextPackets: z.array(z.never()),
  decisions: z.array(z.never()),
  issues: z.array(z.never()),
  branches: z.array(z.never()),
  humanInputs: z.array(z.never()),
  canvasNodes: z.array(canvasNodeSchema),
  budget: z.object({
    usedTokens: z.number().int().nonnegative(),
    limitTokens: z.number().int().positive(),
    usedCostMicros: z.number().int().nonnegative(),
    runningSessions: z.number().int().nonnegative(),
    maxConcurrency: z.number().int().positive(),
  }),
  lastEventSequence: z.number().int().nonnegative(),
});

export type OpencodeWorkspaceView = z.infer<typeof workspaceViewSchema>;

export const workspaceEventTypeSchema = z.enum([
  "workspace.created",
  "workspace.state_changed",
  "canvas.node_created",
  "canvas.node_started",
  "canvas.node_progress",
  "canvas.node_completed",
  "canvas.node_failed",
  "canvas.node_stopped",
  "canvas.node_renamed",
  "canvas.node_archived",
  "canvas.node_restored",
]);

export type OpencodeWorkspaceEventType = z.infer<typeof workspaceEventTypeSchema>;

export const workspaceEventSchema = z.object({
  id,
  type: workspaceEventTypeSchema,
  schemaVersion: z.literal(WORKSPACE_EVENT_SCHEMA_VERSION),
  workspaceId: id,
  planVersionId: z.null(),
  taskId: z.null(),
  sessionId: id.nullable(),
  runId: z.null(),
  sequence: z.number().int().positive(),
  timestamp: iso,
  payload: z.record(z.string(), z.unknown()),
});

export type OpencodeWorkspaceEvent = z.infer<typeof workspaceEventSchema>;

export const externalSessionSchema = z.object({
  provider: z.literal("opencode"),
  id,
  title: z.string(),
  cwd: z.string(),
  createdAt: iso,
  updatedAt: iso,
  messageCount: z.number().int().nonnegative(),
  preview: z.string(),
});

export type OpencodeExternalSession = z.infer<typeof externalSessionSchema>;

const failure = z.object({ message: z.string() });
const errors = { not_found: failure, invalid_input: failure, conflict: failure };

export const workspaceRpcSchema = Rpc.define({
  id: WORKSPACE_PLUGIN_ID,
  methods: {
    listWorkspaces: {
      input: z.object({ directory: z.string().optional() }).strict(),
      output: z.object({ workspaces: z.array(z.object({ id, name: z.string(), rootPath: z.string(), status: workspaceSchema.shape.status, updatedAt: iso })) }),
    },
    createWorkspace: {
      input: z.object({
        name: z.string().trim().min(1).max(120),
        rootPath: z.string().trim().min(1),
        autonomyLevel: z.enum(["conservative", "balanced", "autonomous"]).optional(),
      }).strict(),
      output: workspaceViewSchema,
      errors,
    },
    getWorkspace: { input: z.object({ workspaceId: id }).strict(), output: workspaceViewSchema, errors },
    getEvents: {
      input: z.object({ workspaceId: id, after: z.number().int().nonnegative() }).strict(),
      output: z.object({ events: z.array(workspaceEventSchema), lastSequence: z.number().int().nonnegative() }),
      errors,
    },
    createNode: {
      input: z.object({ workspaceId: id, prompt: z.string().trim().min(1), parentNodeId: id.optional(), harness: z.literal("opencode").optional() }).strict(),
      output: canvasNodeSchema,
      errors,
    },
    sendNodeMessage: {
      input: z.object({ workspaceId: id, nodeId: id, message: z.string().trim().min(1) }).strict(),
      output: canvasNodeSchema,
      errors,
    },
    stopNode: { input: z.object({ workspaceId: id, nodeId: id }).strict(), output: canvasNodeSchema, errors },
    setNodeArchived: {
      input: z.object({ workspaceId: id, nodeId: id, archived: z.boolean() }).strict(),
      output: canvasNodeSchema,
      errors,
    },
    renameNode: {
      input: z.object({ workspaceId: id, nodeId: id, title: z.string().trim().min(1).max(80) }).strict(),
      output: canvasNodeSchema,
      errors,
    },
    listExternalSessions: {
      input: z.object({ workspaceId: id, provider: z.enum(["claude-code", "opencode"]).optional() }).strict(),
      output: z.object({ sessions: z.array(externalSessionSchema) }),
      errors,
    },
    importExternalSessions: {
      input: z.object({ workspaceId: id, sessions: z.array(z.object({ provider: z.enum(["claude-code", "opencode"]), id })).min(1).max(50) }).strict(),
      output: z.object({ nodes: z.array(canvasNodeSchema), skipped: z.number().int().nonnegative() }),
      errors,
    },
  },
  events: {
    updated: { schema: z.object({ event: workspaceEventSchema }).strict() },
  },
});

export function nodeStatus(session: NativeSession): CanvasNodeStatus {
  if (session.outcome === "failed") return "failed";
  if (session.outcome === "interrupted") return "stopped";
  if (session.outcome === "succeeded") return "completed";
  if (session.time.idle !== undefined) return "completed";
  if (session.time.busy !== undefined) return "running";
  return "starting";
}

export function nativeParentID(session: NativeSession): string | undefined {
  if (session.parentID) return session.parentID;
  const courier = session.metadata?.courier;
  if (courier && typeof courier === "object" && "parentID" in courier && typeof courier.parentID === "string") {
    return courier.parentID;
  }
  return undefined;
}

export interface NativeSession {
  id: string;
  parentID?: string;
  title?: string;
  projectID?: string;
  agent?: string;
  model?: { providerID: string; id: string };
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
  outcome?: "succeeded" | "failed" | "interrupted";
  time: { created: number; updated: number; busy?: number; idle?: number; archived?: number };
  metadata?: Record<string, unknown>;
  location?: { directory?: string };
}

export interface NativeMessage {
  id: string;
  type: string;
  time?: { created?: number; completed?: number };
  text?: string;
  content?: Array<{
    type?: string;
    text?: string;
    tool?: string;
    name?: string;
    callID?: string;
    state?: {
      status?: string;
      input?: unknown;
      content?: unknown;
      error?: unknown;
      metadata?: unknown;
    };
  }>;
  error?: { name?: string; message?: string } | string;
  cost?: number;
  tokens?: NativeSession["tokens"];
}

export interface NativeCursor {
  previous?: string | null;
  next?: string | null;
}

export interface SessionPort {
  list(input: { directory?: string; limit?: number; cursor?: string }): Promise<{ data: NativeSession[]; cursor: NativeCursor }>;
  create(input: {
    title?: string;
    parentID?: string;
    location?: { directory: string };
    metadata?: Record<string, unknown>;
  }): Promise<NativeSession>;
  get(input: { sessionID: string }): Promise<NativeSession>;
  messages(input: { sessionID: string }): Promise<readonly NativeMessage[]>;
  prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue"; metadata?: Record<string, unknown> }): Promise<unknown>;
  interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>;
  update(input: { sessionID: string; title?: string }): Promise<unknown>;
}
