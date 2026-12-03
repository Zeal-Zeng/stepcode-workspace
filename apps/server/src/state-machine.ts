import type { TaskStatus, WorkspaceStatus } from "@step-workspace/contracts";
import { conflict } from "./errors.ts";

const workspaceTransitions: Record<WorkspaceStatus, WorkspaceStatus[]> = {
  draft: ["planning", "running", "paused", "canceled"],
  planning: ["running", "paused", "waiting_for_human", "draft", "canceled", "failed"],
  running: ["paused", "waiting_for_human", "reviewing", "completed", "draft", "failed", "canceled"],
  paused: ["running", "waiting_for_human", "planning", "draft", "canceled"],
  waiting_for_human: ["running", "paused", "draft", "failed", "canceled"],
  reviewing: ["running", "paused", "completed", "draft", "failed", "canceled"],
  completed: ["draft"],
  failed: ["draft", "running"],
  canceled: ["draft"],
};

const taskTransitions: Record<TaskStatus, TaskStatus[]> = {
  planned: ["ready", "running", "waiting", "canceled", "failed"],
  ready: ["running", "waiting", "canceled", "failed"],
  running: ["waiting", "review", "done", "failed", "canceled"],
  waiting: ["ready", "running", "failed", "canceled"],
  review: ["done", "running", "canceled", "failed"],
  done: [],
  failed: [],
  canceled: [],
};

export function assertWorkspaceTransition(from: WorkspaceStatus, to: WorkspaceStatus): void {
  if (from === to) return;
  if (!workspaceTransitions[from].includes(to)) {
    throw conflict(`Cannot transition workspace from ${from} to ${to}`, { from, to });
  }
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (from === to) return;
  if (!taskTransitions[from].includes(to)) {
    throw conflict(`Cannot transition task from ${from} to ${to}`, { from, to });
  }
}
