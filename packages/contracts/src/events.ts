import type { Id, IsoDateTime } from "./types.ts";

export const WORKSPACE_EVENT_SCHEMA_VERSION = 1;

export type WorkspaceEventType =
  | "workspace.created"
  | "workspace.state_changed"
  | "goal.updated"
  | "plan.created"
  | "plan.replanned"
  | "task.created"
  | "task.state_changed"
  | "task.health_changed"
  | "task.staled"
  | "session.started"
  | "session.progress"
  | "session.settled"
  | "session.failed"
  | "artifact.created"
  | "artifact.versioned"
  | "issue.created"
  | "issue.resolved"
  | "branch.created"
  | "branch.merged"
  | "context.created"
  | "context.updated"
  | "decision.recorded"
  | "human_input.requested"
  | "human_input.answered"
  | "human_input.expired"
  | "budget.threshold_reached"
  | "workspace.completed"
  | "canvas.node_created"
  | "canvas.node_started"
  | "canvas.node_progress"
  | "canvas.node_completed"
  | "canvas.node_failed"
  | "canvas.node_stopped"
  | "canvas.node_renamed"
  | "canvas.node_model_changed"
  | "canvas.node_archived"
  | "canvas.node_restored";

export interface WorkspaceEvent<T = Record<string, unknown>> {
  id: Id;
  type: WorkspaceEventType;
  schemaVersion: number;
  workspaceId: Id;
  planVersionId: Id | null;
  taskId: Id | null;
  sessionId: Id | null;
  runId: string | null;
  sequence: number;
  timestamp: IsoDateTime;
  payload: T;
}

export interface TaskStateChangedPayload {
  from: string;
  to: string;
  reason: string | null;
}

export interface PlanReplannedPayload {
  reason: string;
  addedTaskIds: Id[];
  removedTaskIds: Id[];
  changedDependencyIds: Id[];
  staleTaskIds: Id[];
}

export interface SessionProgressPayload {
  eventType: string;
  summary: string;
  usage?: Record<string, unknown>;
}

export interface HumanInputRequestedPayload {
  requestId: Id;
  question: string;
  blockingScope: Id[];
}
