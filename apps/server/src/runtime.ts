import type {
  Artifact,
  Branch,
  CreateWorkspaceInput,
  Decision,
  Goal,
  GoalBriefInput,
  HumanInputAnswerInput,
  HumanInputRequest,
  HumanInputRequest as HumanInputRequestType,
  Id,
  Issue,
  PlanVersion,
  Session,
  StartRunResponse,
  TaskNode,
  WorkspaceEvent,
  WorkspaceStatus,
  WorkspaceView,
} from "@step-workspace/contracts";
import { conflict, invalidInput, notFound } from "./errors.ts";
import { contentHash, createId } from "./ids.ts";
import { InMemoryWorkspaceRepository } from "./repository.ts";
import { assertTaskTransition, assertWorkspaceTransition } from "./state-machine.ts";

export interface AgentRunner {
  run(workspaceId: Id): Promise<void>;
  resume(workspaceId: Id): Promise<void>;
  resumeAfterHumanInput(workspaceId: Id, requestId: Id): Promise<void>;
  reset?(workspaceId: Id): Promise<void> | void;
}

export interface TaskBlueprint {
  key: string;
  title: string;
  objective: string;
  dependsOn?: string[];
  type?: TaskNode["type"];
  riskLevel?: TaskNode["riskLevel"];
  acceptanceCriteria?: string[];
  outputContract?: Record<string, unknown>;
}

export interface PlanResult {
  plan: PlanVersion;
  tasks: TaskNode[];
}

export interface DynamicBranchDetails {
  title: string;
  objective: string;
  acceptanceCriteria?: string[];
  outputContract?: Record<string, unknown>;
  riskLevel?: TaskNode["riskLevel"];
}

export interface HumanInputDetails {
  question: string;
  context: string;
  options: HumanInputRequest["options"];
  recommendation: string | null;
  impact: string;
  defaultBehavior?: HumanInputRequest["defaultBehavior"];
}

export interface WorkspaceHost {
  getView(workspaceId: Id): WorkspaceView;
  createPlan(workspaceId: Id, reason: string, blueprints: TaskBlueprint[]): PlanResult;
  setWorkspaceStatus(workspaceId: Id, to: WorkspaceStatus, reason: string | null): void;
  setTaskStatus(taskId: Id, to: TaskNode["status"], reason?: string | null, progress?: number): void;
  startSession(workspaceId: Id, taskId: Id, summary: string): Session;
  progressSession(workspaceId: Id, session: Session, summary: string): void;
  settleSession(workspaceId: Id, session: Session, outcome: "completed" | "failed"): void;
  createArtifact(workspaceId: Id, taskId: Id, input: Omit<Artifact, "id" | "workspaceId" | "producerTaskId" | "createdAt">): Artifact;
  createIssue(workspaceId: Id, taskId: Id, input: Pick<Issue, "kind" | "severity" | "summary" | "impactedTaskIds" | "blocking" | "suggestedAction"> & { evidence?: Id[] }): Issue;
  createDynamicBranch(workspaceId: Id, originTaskId: Id, issueId: Id, details?: DynamicBranchDetails): { task: TaskNode; branch: Branch };
  requestHumanInput(workspaceId: Id, taskId: Id, issueId: Id, blockingScope: Id[], details?: HumanInputDetails): HumanInputRequest;
  resolveIssue(workspaceId: Id, issueId: Id, resolution: Record<string, unknown>): void;
  mergeBranch(workspaceId: Id, branchId: Id, artifactRefs: Id[]): void;
  updateContextPackets(workspaceId: Id, taskIds: Id[], decisionId: Id): void;
  completeWorkspace(workspaceId: Id, summary: string, artifactRefs: Id[]): void;
}

export class WorkspaceRuntime implements WorkspaceHost {
  private readonly activeRuns = new Set<Id>();

  constructor(
    readonly repository: InMemoryWorkspaceRepository,
    readonly runner: AgentRunner,
  ) {}

  createWorkspace(input: CreateWorkspaceInput): WorkspaceView {
    return this.repository.createWorkspace(input);
  }

  listWorkspaces(): WorkspaceView["workspace"][] {
    return this.repository.listWorkspaces();
  }

  getView(workspaceId: Id): WorkspaceView {
    this.assertWorkspace(workspaceId);
    return this.repository.getView(workspaceId);
  }

  getEvents(workspaceId: Id, after = 0): WorkspaceEvent[] {
    this.assertWorkspace(workspaceId);
    return this.repository.getEvents(workspaceId, after);
  }

  setGoal(workspaceId: Id, input: GoalBriefInput): WorkspaceView {
    const view = this.getView(workspaceId);
    if (!["draft", "planning"].includes(view.workspace.status)) {
      throw conflict("Goal can only be changed before a run starts");
    }
    const now = new Date().toISOString();
    const goal: Goal = {
      id: view.goal?.id ?? createId("goal"),
      workspaceId,
      objective: input.objective,
      successCriteria: input.successCriteria ?? [],
      nonGoals: input.nonGoals ?? [],
      constraints: input.constraints ?? [],
      acceptance: input.acceptance ?? [],
      version: (view.goal?.version ?? 0) + 1,
      createdAt: view.goal?.createdAt ?? now,
      updatedAt: now,
    };
    this.repository.appendEvent(workspaceId, "goal.updated", {
      goal,
      version: goal.version,
      changedFields: ["objective", "successCriteria", "nonGoals", "constraints", "acceptance"],
    });
    return this.getView(workspaceId);
  }

  async run(workspaceId: Id): Promise<StartRunResponse> {
    let view = this.getView(workspaceId);
    if (!view.goal) throw invalidInput("A goal brief is required before starting a run");
    if (this.activeRuns.has(workspaceId)) throw conflict("A run is already active");
    if (view.workspace.status === "completed") {
      this.setWorkspaceStatus(workspaceId, "draft", "restart");
      view = this.getView(workspaceId);
    }
    if (!["draft", "planning", "failed"].includes(view.workspace.status)) {
      throw conflict(`Cannot run workspace in ${view.workspace.status} state`);
    }
    this.activeRuns.add(workspaceId);
    try {
      if (view.workspace.status === "draft") this.setWorkspaceStatus(workspaceId, "planning", "run_requested");
      await this.runner.run(workspaceId);
      const result = this.getView(workspaceId);
      return {
        workspaceId,
        planVersionId: result.plan?.id ?? "",
        taskIds: result.plan?.taskIds ?? [],
      };
    } catch (error) {
      const current = this.getView(workspaceId);
      if (!["completed", "canceled", "failed"].includes(current.workspace.status)) {
        this.setWorkspaceStatus(workspaceId, "failed", "agent_run_failed");
      }
      throw error;
    } finally {
      this.activeRuns.delete(workspaceId);
    }
  }

  pause(workspaceId: Id): WorkspaceView {
    const view = this.getView(workspaceId);
    if (view.workspace.status === "paused") return view;
    this.setWorkspaceStatus(workspaceId, "paused", "user_requested");
    for (const task of view.tasks) {
      if (task.status === "running") this.setTaskStatus(task.id, "waiting", "approval", task.progress);
    }
    return this.getView(workspaceId);
  }

  async resume(workspaceId: Id): Promise<WorkspaceView> {
    const view = this.getView(workspaceId);
    if (view.workspace.status !== "paused") throw conflict("Workspace is not paused");
    const pendingInput = view.humanInputs.some((request) => request.status === "pending");
    this.setWorkspaceStatus(workspaceId, pendingInput ? "waiting_for_human" : "running", "user_requested");
    for (const task of view.tasks) {
      if (task.status === "waiting" && task.waitingReason === "approval") {
        this.setTaskStatus(task.id, "ready", "workspace_resumed", task.progress);
      }
    }
    if (!pendingInput) await this.runner.resume(workspaceId);
    return this.getView(workspaceId);
  }

  reset(workspaceId: Id): WorkspaceView {
    if (this.activeRuns.has(workspaceId)) throw conflict("Cannot reset while a run is active");
    void this.runner.reset?.(workspaceId);
    this.setWorkspaceStatus(workspaceId, "draft", "reset");
    return this.getView(workspaceId);
  }

  async answerHumanInput(workspaceId: Id, requestId: Id, input: HumanInputAnswerInput): Promise<WorkspaceView> {
    const view = this.getView(workspaceId);
    const request = view.humanInputs.find((candidate) => candidate.id === requestId);
    if (!request) throw notFound("Human input request not found");
    if (request.kind === "tool_approval") throw conflict("Tool approvals must use the approvals endpoint");
    if (request.status !== "pending") throw conflict("Human input request has already been answered");
    if (input.optionId && !request.options.some((option) => option.id === input.optionId)) {
      throw invalidInput("Unknown human input option");
    }
    if (!input.optionId && !input.text && input.confirmed === undefined) {
      throw invalidInput("An option, text answer, or confirmation is required");
    }
    const now = new Date().toISOString();
    const statement = input.optionId
      ? request.options.find((option) => option.id === input.optionId)?.title ?? input.optionId
      : input.text ?? "用户确认采用推荐方案";
    const decision: Decision = {
      id: createId("decision"),
      workspaceId,
      statement,
      rationale: "用户回答人工输入请求",
      source: "human",
      sourceRequestId: requestId,
      affectedTaskIds: request.blockingScope,
      artifactRefs: [],
      createdBy: "user",
      createdAt: now,
    };
    const answered: HumanInputRequestType = {
      ...request,
      status: "answered",
      answeredBy: "user",
      answer: { ...input },
      decisionId: decision.id,
      answeredAt: now,
    };
    this.repository.appendEvent(workspaceId, "human_input.answered", { request: answered, decision }, { taskId: request.blockingScope[0] ?? null });
    this.updateContextPackets(workspaceId, request.blockingScope, decision.id);
    this.replanAfterHumanInput(workspaceId, request.blockingScope, decision.id);
    this.setWorkspaceStatus(workspaceId, "running", "human_input_answered");
    const issue = view.issues.find((candidate) => candidate.status === "open" && candidate.impactedTaskIds.some((id) => request.blockingScope.includes(id)));
    if (issue) this.resolveIssue(workspaceId, issue.id, { decisionId: decision.id, resolution: statement });
    await this.runner.resumeAfterHumanInput(workspaceId, requestId);
    return this.getView(workspaceId);
  }

  createPlan(workspaceId: Id, reason: string, blueprints: TaskBlueprint[]): PlanResult {
    const view = this.getView(workspaceId);
    if (!blueprints.length) throw invalidInput("A plan requires at least one task");
    if (view.tasks.length + blueprints.length > view.workspace.policy.maxTasks) {
      throw conflict("Workspace task limit exceeded");
    }
    const now = new Date().toISOString();
    const plan: PlanVersion = {
      id: createId("plan"),
      workspaceId,
      version: (view.plan?.version ?? 0) + 1,
      reason,
      taskIds: blueprints.map(() => createId("task")),
      createdAt: now,
    };
    const keyToTask = new Map<string, TaskNode>();
    blueprints.forEach((blueprint, index) => {
      const task: TaskNode = {
        id: plan.taskIds[index]!,
        workspaceId,
        planVersionId: plan.id,
        parentTaskId: null,
        originTaskId: null,
        type: blueprint.type ?? "task",
        title: blueprint.title,
        objective: blueprint.objective,
        status: "planned",
        health: "on_track",
        waitingReason: null,
        progress: 0,
        riskLevel: blueprint.riskLevel ?? "low",
        outputContract: blueprint.outputContract ?? {},
        acceptanceCriteria: blueprint.acceptanceCriteria ?? [],
        contextPacketId: null,
        currentSessionId: null,
        artifactIds: [],
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      keyToTask.set(blueprint.key, task);
    });
    const dependencies = blueprints.flatMap((blueprint) => {
      const from = keyToTask.get(blueprint.key)!;
      return (blueprint.dependsOn ?? []).map((dependencyKey) => {
        const to = keyToTask.get(dependencyKey);
        if (!to) throw invalidInput(`Unknown dependency ${dependencyKey}`);
        return {
          id: createId("dep"),
          workspaceId,
          fromTaskId: to.id,
          toTaskId: from.id,
          kind: "depends_on" as const,
          required: true,
          artifactContract: null,
          versionConstraint: null,
        };
      });
    });
    this.repository.appendEvent(workspaceId, "plan.created", { plan }, { planVersionId: plan.id });
    for (const task of keyToTask.values()) {
      this.repository.appendEvent(workspaceId, "task.created", {
        task,
        parentId: null,
        reason,
        dependencies: dependencies.filter((dependency) => dependency.fromTaskId === task.id),
      }, { planVersionId: plan.id, taskId: task.id });
      this.createContextPacket(workspaceId, task.id, 1);
    }
    return { plan, tasks: [...keyToTask.values()] };
  }

  setWorkspaceStatus(workspaceId: Id, to: WorkspaceStatus, reason: string | null): void {
    const view = this.getView(workspaceId);
    const from = view.workspace.status;
    assertWorkspaceTransition(from, to);
    this.repository.appendEvent(workspaceId, "workspace.state_changed", { from, to, reason });
  }

  setTaskStatus(taskId: Id, to: TaskNode["status"], reason: string | null = null, progress?: number): void {
    const view = this.findTaskView(taskId);
    const from = view.tasks.find((task) => task.id === taskId)!.status;
    assertTaskTransition(from, to);
    this.repository.appendEvent(view.workspace.id, "task.state_changed", { from, to, reason, progress }, { taskId });
  }

  startSession(workspaceId: Id, taskId: Id, summary: string): Session {
    const view = this.getView(workspaceId);
    const session: Session = {
      id: createId("session"),
      workspaceId,
      taskId,
      role: "main",
      stepSessionId: null,
      status: "running",
      modelProvider: "simulated",
      modelId: "simulated-data-agent",
      thinkingLevel: "medium",
      pid: null,
      cwd: view.workspace.rootPath,
      lastEventSequence: view.lastEventSequence,
      startedAt: new Date().toISOString(),
      settledAt: null,
      closedAt: null,
      error: null,
    };
    this.repository.appendEvent(workspaceId, "session.started", { session, summary }, { taskId, sessionId: session.id });
    return session;
  }

  progressSession(workspaceId: Id, session: Session, summary: string): void {
    this.repository.appendEvent(workspaceId, "session.progress", {
      eventType: "simulated_progress",
      summary,
      usage: { inputTokens: 10, outputTokens: 5 },
    }, { taskId: session.taskId, sessionId: session.id });
  }

  settleSession(workspaceId: Id, session: Session, outcome: "completed" | "failed"): void {
    const settled: Session = {
      ...session,
      status: outcome === "completed" ? "settled" : "failed",
      settledAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      error: outcome === "failed" ? { message: "Simulated session failed" } : null,
    };
    this.repository.appendEvent(workspaceId, outcome === "completed" ? "session.settled" : "session.failed", {
      session: settled,
      outcome,
      usage: { inputTokens: 100, outputTokens: 50, cost: 0 },
    }, { taskId: session.taskId, sessionId: session.id });
  }

  createArtifact(workspaceId: Id, taskId: Id, input: Omit<Artifact, "id" | "workspaceId" | "producerTaskId" | "createdAt">): Artifact {
    const artifact: Artifact = {
      ...input,
      id: createId("artifact"),
      workspaceId,
      producerTaskId: taskId,
      createdAt: new Date().toISOString(),
      hash: input.hash || contentHash(input),
    };
    this.repository.appendEvent(workspaceId, "artifact.created", { artifact }, { taskId });
    return artifact;
  }

  createIssue(workspaceId: Id, taskId: Id, input: Pick<Issue, "kind" | "severity" | "summary" | "impactedTaskIds" | "blocking" | "suggestedAction"> & { evidence?: Id[] }): Issue {
    const now = new Date().toISOString();
    const issue: Issue = {
      id: createId("issue"),
      workspaceId,
      taskId,
      kind: input.kind,
      severity: input.severity,
      status: "open",
      summary: input.summary,
      evidence: input.evidence ?? [],
      impactedTaskIds: input.impactedTaskIds,
      blocking: input.blocking,
      suggestedAction: input.suggestedAction,
      resolution: null,
      createdAt: now,
      resolvedAt: null,
    };
    this.repository.appendEvent(workspaceId, "issue.created", { issue, impactedTaskIds: issue.impactedTaskIds }, { taskId });
    return issue;
  }

  createDynamicBranch(workspaceId: Id, originTaskId: Id, issueId: Id, details?: DynamicBranchDetails): { task: TaskNode; branch: Branch } {
    const view = this.getView(workspaceId);
    if (view.tasks.length >= view.workspace.policy.maxTasks) throw conflict("Workspace task limit exceeded");
    const origin = view.tasks.find((task) => task.id === originTaskId);
    if (!origin) throw notFound("Origin task not found");
    const now = new Date().toISOString();
    const task: TaskNode = {
      id: createId("task"),
      workspaceId,
      planVersionId: view.plan?.id ?? createId("plan"),
      parentTaskId: originTaskId,
      originTaskId,
      type: "branch",
      title: details?.title ?? "重复主键修复支线",
      objective: details?.objective ?? "验证重复主键清洗规则并产出可复用 SQL",
      status: "planned",
      health: "on_track",
      waitingReason: null,
      progress: 0,
      riskLevel: details?.riskLevel ?? "medium",
      outputContract: details?.outputContract ?? { artifacts: [{ type: "code", name: "dwd_order_dedup.sql", required: true }] },
      acceptanceCriteria: details?.acceptanceCriteria ?? ["主键唯一", "保留最新更新时间", "不修改 ODS"],
      contextPacketId: null,
      currentSessionId: null,
      artifactIds: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    const branch: Branch = {
      id: createId("branch"),
      workspaceId,
      originTaskId,
      issueId,
      taskId: task.id,
      reason: details?.objective ?? "隔离重复主键调查与清洗规则验证",
      status: "planned",
      resultArtifactRefs: [],
      createdAt: now,
      mergedAt: null,
    };
    this.repository.appendEvent(workspaceId, "task.created", {
      task,
      parentId: originTaskId,
      reason: "Main Agent 动态创建 fix branch",
      dependency: {
        id: createId("dep"),
        workspaceId,
        fromTaskId: task.id,
        toTaskId: originTaskId,
        kind: "branched_from",
        required: false,
        artifactContract: null,
        versionConstraint: null,
      },
    }, { taskId: task.id });
    this.repository.appendEvent(workspaceId, "branch.created", { branch, originTaskId }, { taskId: task.id });
    this.createContextPacket(workspaceId, task.id, 1);
    return { task, branch };
  }

  requestHumanInput(workspaceId: Id, taskId: Id, issueId: Id, blockingScope: Id[], details?: HumanInputDetails): HumanInputRequest {
    const request: HumanInputRequest = {
      id: createId("hir"),
      workspaceId,
      question: details?.question ?? "重复主键按哪个口径清洗？",
      context: details?.context ?? "DWD 任务发现 ODS 订单表存在重复主键，需要确认历史追踪口径。",
      options: details?.options ?? [
        { id: "latest", title: "按最新更新时间保留", description: "每个订单只保留最新记录", recommended: true },
        { id: "all", title: "保留全部并增加版本字段", description: "保留历史版本并追加版本号", recommended: false },
      ],
      recommendation: details?.recommendation ?? "latest",
      impact: details?.impact ?? "影响历史追踪、DWD 模型和下游质量报告",
      blockingScope,
      defaultBehavior: details?.defaultBehavior ?? "pause_affected",
      status: "pending",
      requestedBy: "simulated_main_agent",
      answeredBy: null,
      answer: null,
      decisionId: null,
      createdAt: new Date().toISOString(),
      deadlineAt: null,
      answeredAt: null,
    };
    this.repository.appendEvent(workspaceId, "human_input.requested", {
      request,
      requestId: request.id,
      question: request.question,
      blockingScope,
    }, { taskId });
    this.setWorkspaceStatus(workspaceId, "waiting_for_human", "human_input");
    for (const id of blockingScope) {
      const task = this.getView(workspaceId).tasks.find((candidate) => candidate.id === id);
      if (task?.status === "running") this.setTaskStatus(id, "waiting", "human_input", 55);
    }
    return request;
  }

  resolveIssue(workspaceId: Id, issueId: Id, resolution: Record<string, unknown>): void {
    const issue = this.getView(workspaceId).issues.find((candidate) => candidate.id === issueId);
    if (!issue) throw notFound("Issue not found");
    const resolved: Issue = { ...issue, status: "resolved", resolution, resolvedAt: new Date().toISOString() };
    this.repository.appendEvent(workspaceId, "issue.resolved", { issue: resolved, issueId, resolution }, { taskId: issue.taskId });
  }

  mergeBranch(workspaceId: Id, branchId: Id, artifactRefs: Id[]): void {
    const branch = this.getView(workspaceId).branches.find((candidate) => candidate.id === branchId);
    if (!branch) throw notFound("Branch not found");
    const merged: Branch = { ...branch, status: "merged", resultArtifactRefs: artifactRefs, mergedAt: new Date().toISOString() };
    this.repository.appendEvent(workspaceId, "branch.merged", { branch: merged, branchId, artifactRefs }, { taskId: branch.taskId });
  }

  updateContextPackets(workspaceId: Id, taskIds: Id[], decisionId: Id): void {
    const view = this.getView(workspaceId);
    for (const taskId of taskIds) {
      const task = view.tasks.find((candidate) => candidate.id === taskId);
      if (!task) continue;
      const current = view.contextPackets.find((packet) => packet.id === task.contextPacketId);
      this.createContextPacket(workspaceId, taskId, (current?.version ?? 0) + 1, [decisionId]);
    }
  }

  completeWorkspace(workspaceId: Id, summary: string, artifactRefs: Id[]): void {
    this.setWorkspaceStatus(workspaceId, "completed", "acceptance_criteria_met");
    this.repository.appendEvent(workspaceId, "workspace.completed", { artifactRefs, summary });
  }

  private replanAfterHumanInput(workspaceId: Id, taskIds: Id[], decisionId: Id): void {
    const view = this.getView(workspaceId);
    const branch = view.branches.find((candidate) => candidate.status === "planned");
    const branchTaskTitle = branch ? view.tasks.find((task) => task.id === branch.taskId)?.title : undefined;
    const plan: PlanVersion = {
      id: createId("plan"),
      workspaceId,
      version: (view.plan?.version ?? 0) + 1,
      reason: `人工决策 ${decisionId}：纳入支线「${branchTaskTitle ?? "新任务"}」并重跑受影响任务`,
      taskIds: view.tasks.map((task) => task.id),
      createdAt: new Date().toISOString(),
    };
    const addedTaskIds = branch ? [branch.taskId] : [];
    const target = view.tasks.find((task) =>
      taskIds.includes(task.id)
      && task.id !== branch?.originTaskId
      && /质量|汇总|结论|验收|测试/u.test(task.title),
    ) ?? view.tasks.find((task) => taskIds.includes(task.id) && task.id !== branch?.originTaskId);
    const dependencies = branch && target && !view.dependencies.some((dependency) =>
      dependency.fromTaskId === branch.taskId && dependency.toTaskId === target.id,
    ) ? [{
      id: createId("dep"),
      workspaceId,
      fromTaskId: branch.taskId,
      toTaskId: target.id,
      kind: "depends_on" as const,
      required: true,
      artifactContract: null,
      versionConstraint: null,
    }] : [];
    this.repository.appendEvent(workspaceId, "plan.replanned", {
      plan,
      reason: plan.reason,
      addedTaskIds,
      removedTaskIds: [],
      changedDependencyIds: dependencies.map((dependency) => dependency.id),
      staleTaskIds: taskIds,
      dependencies,
    }, { planVersionId: plan.id });
  }

  private createContextPacket(workspaceId: Id, taskId: Id, version: number, decisionRefs: Id[] = []): void {
    const view = this.getView(workspaceId);
    const task = view.tasks.find((candidate) => candidate.id === taskId);
    if (!task) throw notFound("Task not found");
    const packet = {
      id: createId("ctx"),
      workspaceId,
      taskId,
      version,
      goalRefs: view.goal ? [view.goal.id] : [],
      projectRefs: [view.workspace.rootPath],
      artifactRefs: [...task.artifactIds],
      decisionRefs,
      constraints: view.goal?.constraints ?? [],
      assumptions: [],
      snippets: [],
      contentHash: "",
      createdAt: new Date().toISOString(),
    };
    packet.contentHash = contentHash(packet);
    this.repository.appendEvent(workspaceId, version === 1 ? "context.created" : "context.updated", {
      contextPacket: packet,
      contextPacketId: packet.id,
      version,
      reason: version === 1 ? "task_created" : "human_decision",
    }, { taskId });
  }

  private findTaskView(taskId: Id): WorkspaceView {
    for (const workspace of this.repository.listWorkspaces()) {
      const view = this.repository.getView(workspace.id);
      if (view.tasks.some((task) => task.id === taskId)) return view;
    }
    throw notFound("Task not found");
  }

  private assertWorkspace(workspaceId: Id): void {
    if (!this.repository.listWorkspaces().some((workspace) => workspace.id === workspaceId)) {
      throw notFound("Workspace not found");
    }
  }
}
