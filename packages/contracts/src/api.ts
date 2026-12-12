import type {
  AutonomyLevel,
  CanvasNode,
  ExternalSessionProvider,
  ExternalSessionSummary,
  HarnessId,
  Id,
  ModelInfo,
  ModelRef,
  WorkspacePolicy,
  WorkspaceStatus,
  WorkspaceView,
} from "./types.ts";

export interface CreateWorkspaceInput {
  name: string;
  rootPath: string;
  autonomyLevel?: AutonomyLevel;
  policy?: Partial<WorkspacePolicy>;
}

export interface GoalBriefInput {
  objective: string;
  successCriteria?: string[];
  nonGoals?: string[];
  constraints?: string[];
  acceptance?: string[];
}

export interface UserIntentInput {
  type: "add_constraint" | "comment_task" | "request_replan" | "pause" | "resume" | "retry_task";
  taskId?: Id;
  message?: string;
}

export interface HumanInputAnswerInput {
  optionId?: string;
  text?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface WorkspaceListResponse {
  workspaces: Array<{
    id: Id;
    name: string;
    rootPath: string;
    status: WorkspaceStatus;
    updatedAt: string;
  }>;
}

export interface WorkspaceResponse {
  workspace: WorkspaceView;
}

export interface EventHistoryResponse {
  events: import("./events.ts").WorkspaceEvent[];
  lastSequence: number;
}

export interface StartRunResponse {
  workspaceId: Id;
  planVersionId: Id;
  taskIds: Id[];
}

export interface ExternalSessionsResponse {
  sessions: ExternalSessionSummary[];
}

export interface ImportExternalSessionsInput {
  sessions: Array<{
    provider: ExternalSessionProvider;
    id: string;
  }>;
}

export interface RenameCanvasNodeInput {
  title: string;
}

export interface ModelsResponse {
  models: ModelInfo[];
}

export interface HarnessInfo {
  id: HarnessId;
  name: string;
}

export interface HarnessesResponse {
  harnesses: HarnessInfo[];
}

export interface CreateCanvasNodeInput {
  prompt: string;
  parentNodeId?: Id;
  model?: ModelRef;
  harness?: HarnessId;
}

export interface ImportExternalSessionsResponse {
  nodes: CanvasNode[];
  skipped: number;
}
