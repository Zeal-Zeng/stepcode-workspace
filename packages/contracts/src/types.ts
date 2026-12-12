export type Id = string;
export type IsoDateTime = string;

/** Execution engine that runs a session. */
export type HarnessId = "stepcode" | "opencode";

/** Model selection for a session run. */
export interface ModelRef {
  provider: string;
  modelId: string;
}

/** One model advertised by the engine's model catalog. */
export interface ModelInfo {
  provider: string;
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  thinking?: boolean;
  images?: boolean;
}

export type WorkspaceStatus =
  | "draft"
  | "planning"
  | "running"
  | "paused"
  | "waiting_for_human"
  | "reviewing"
  | "completed"
  | "failed"
  | "canceled";

export type AutonomyLevel = "conservative" | "balanced" | "autonomous";

export type TaskType = "goal" | "task" | "issue" | "branch" | "review" | "join";
export type TaskStatus = "planned" | "ready" | "running" | "waiting" | "review" | "done" | "failed" | "canceled";
export type TaskHealth = "on_track" | "at_risk" | "blocked" | "failed";
export type WaitingReason =
  | "dependency"
  | "human_input"
  | "approval"
  | "budget"
  | "external_resource"
  | "stale_input"
  | "conflict";

export type DependencyKind = "contains" | "depends_on" | "consumes" | "blocks" | "informs" | "branched_from";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type SessionRole = "main" | "child";
export type SessionStatus = "starting" | "ready" | "running" | "settled" | "failed" | "canceled" | "closed";
export type ArtifactSensitivity = "public" | "internal" | "confidential" | "secret";
export type HumanInputStatus = "pending" | "answered" | "dismissed" | "expired" | "canceled";

export interface WorkspacePolicy {
  maxConcurrency: number;
  maxTasks: number;
  maxTokens: number;
  allowedRoots: string[];
  requireApprovalForHighRisk: boolean;
  allowExternalNetwork: boolean;
}

export interface Workspace {
  id: Id;
  name: string;
  rootPath: string;
  status: WorkspaceStatus;
  autonomyLevel: AutonomyLevel;
  policy: WorkspacePolicy;
  currentPlanVersionId: Id | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface Goal {
  id: Id;
  workspaceId: Id;
  objective: string;
  successCriteria: string[];
  nonGoals: string[];
  constraints: string[];
  acceptance: string[];
  version: number;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface PlanVersion {
  id: Id;
  workspaceId: Id;
  version: number;
  reason: string;
  taskIds: Id[];
  createdAt: IsoDateTime;
}

export interface TaskNode {
  id: Id;
  workspaceId: Id;
  planVersionId: Id;
  parentTaskId: Id | null;
  originTaskId: Id | null;
  type: TaskType;
  title: string;
  objective: string;
  status: TaskStatus;
  health: TaskHealth;
  waitingReason: WaitingReason | null;
  progress: number;
  riskLevel: RiskLevel;
  outputContract: Record<string, unknown>;
  acceptanceCriteria: string[];
  contextPacketId: Id | null;
  currentSessionId: Id | null;
  artifactIds: Id[];
  version: number;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface TaskDependency {
  id: Id;
  workspaceId: Id;
  fromTaskId: Id;
  toTaskId: Id;
  kind: DependencyKind;
  required: boolean;
  artifactContract: Record<string, unknown> | null;
  versionConstraint: string | null;
}

export interface Session {
  id: Id;
  workspaceId: Id;
  taskId: Id | null;
  role: SessionRole;
  stepSessionId: string | null;
  status: SessionStatus;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  pid: number | null;
  cwd: string;
  lastEventSequence: number;
  startedAt: IsoDateTime;
  settledAt: IsoDateTime | null;
  closedAt: IsoDateTime | null;
  error: Record<string, unknown> | null;
}

export interface Artifact {
  id: Id;
  workspaceId: Id;
  producerTaskId: Id | null;
  type: string;
  name: string;
  uri: string;
  version: string;
  hash: string;
  schema: Record<string, unknown> | null;
  summary: string;
  sensitivity: ArtifactSensitivity;
  sizeBytes: number | null;
  createdAt: IsoDateTime;
}

export interface ContextPacket {
  id: Id;
  workspaceId: Id;
  taskId: Id | null;
  version: number;
  goalRefs: Id[];
  projectRefs: string[];
  artifactRefs: Id[];
  decisionRefs: Id[];
  constraints: string[];
  assumptions: string[];
  snippets: Array<{ title: string; content: string; source: string }>;
  contentHash: string;
  createdAt: IsoDateTime;
}

export interface Decision {
  id: Id;
  workspaceId: Id;
  statement: string;
  rationale: string;
  source: "main_agent" | "human" | "review_task";
  sourceRequestId: Id | null;
  affectedTaskIds: Id[];
  artifactRefs: Id[];
  createdBy: string;
  createdAt: IsoDateTime;
}

export interface Issue {
  id: Id;
  workspaceId: Id;
  taskId: Id;
  kind: string;
  severity: RiskLevel;
  status: "open" | "investigating" | "resolved" | "dismissed";
  summary: string;
  evidence: Id[];
  impactedTaskIds: Id[];
  blocking: boolean;
  suggestedAction: string | null;
  resolution: Record<string, unknown> | null;
  createdAt: IsoDateTime;
  resolvedAt: IsoDateTime | null;
}

export interface Branch {
  id: Id;
  workspaceId: Id;
  originTaskId: Id;
  issueId: Id | null;
  taskId: Id;
  reason: string;
  status: "planned" | "running" | "merged" | "discarded" | "failed";
  resultArtifactRefs: Id[];
  createdAt: IsoDateTime;
  mergedAt: IsoDateTime | null;
}

export interface HumanInputOption {
  id: string;
  title: string;
  description: string;
  recommended: boolean;
}

export interface HumanInputRequest {
  id: Id;
  workspaceId: Id;
  /** Tool dialogs are rendered separately from planning decisions. */
  kind?: "decision" | "tool_approval";
  question: string;
  context: string;
  options: HumanInputOption[];
  recommendation: string | null;
  impact: string;
  blockingScope: Id[];
  defaultBehavior: "pause_affected" | "pause_workspace" | "continue_with_default";
  status: HumanInputStatus;
  requestedBy: string;
  answeredBy: string | null;
  answer: Record<string, unknown> | null;
  decisionId: Id | null;
  /** Engine-specific routing data for tool approval dialogs. */
  metadata?: Record<string, unknown>;
  createdAt: IsoDateTime;
  deadlineAt: IsoDateTime | null;
  answeredAt: IsoDateTime | null;
}

export type CanvasNodeStatus = "starting" | "running" | "completed" | "failed" | "stopped";
export type CanvasMessageRole = "user" | "assistant" | "tool";
export type ExternalSessionProvider = "claude-code" | "opencode";

export interface CanvasNodeOrigin {
  provider: ExternalSessionProvider;
  sessionId: string;
  cwd: string;
}

export interface ExternalSessionSummary {
  provider: ExternalSessionProvider;
  id: string;
  title: string;
  cwd: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  messageCount: number;
  preview: string;
}

export type CanvasToolStatus = "pending" | "running" | "completed" | "error";

export interface CanvasMessage {
  id: Id;
  role: CanvasMessageRole;
  content: string;
  timestamp: IsoDateTime;
  toolName?: string;
  toolCallId?: string;
  toolStatus?: CanvasToolStatus;
  toolInput?: unknown;
  toolOutput?: string;
  toolError?: string;
  toolExitCode?: number;
}

export type CanvasNodeTitleSource = "prompt" | "import" | "agent" | "user";

export interface CanvasNode {
  id: Id;
  workspaceId: Id;
  parentNodeId: Id | null;
  title: string;
  /** Where the current title came from. Absent on legacy nodes; treat as "prompt" unless imported. */
  titleSource?: CanvasNodeTitleSource;
  prompt: string;
  status: CanvasNodeStatus;
  /** Engine that runs this session. Absent on legacy nodes; treat as "stepcode". */
  harness: HarnessId;
  /** Model for this node's runs; absent or null means the engine default. */
  modelProvider?: string | null;
  modelId?: string | null;
  /** Engine-native session id for the live run or an imported resumable session. */
  harnessSessionId: string | null;
  summary: string;
  handoffSummary: string;
  messages: CanvasMessage[];
  error: string | null;
  /** Set when this node was imported from an external agent session. */
  origin?: CanvasNodeOrigin | null;
  /** Set when the user archives the session; the node and its descendants leave the default canvas. Absent on legacy nodes. */
  archivedAt?: IsoDateTime | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface BudgetSummary {
  usedTokens: number;
  limitTokens: number;
  usedCostMicros: number;
  runningSessions: number;
  maxConcurrency: number;
}

export interface WorkspaceView {
  workspace: Workspace;
  goal: Goal | null;
  plan: PlanVersion | null;
  tasks: TaskNode[];
  dependencies: TaskDependency[];
  sessions: Session[];
  artifacts: Artifact[];
  contextPackets: ContextPacket[];
  decisions: Decision[];
  issues: Issue[];
  branches: Branch[];
  humanInputs: HumanInputRequest[];
  canvasNodes: CanvasNode[];
  budget: BudgetSummary;
  lastEventSequence: number;
}
