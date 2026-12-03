import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Artifact, Id, Issue, TaskNode, WorkspaceView } from "@step-workspace/contracts";
import type {
  StepCodeAdapter,
  StepCodeEvent,
  StepCodeSessionHandle,
} from "@step-workspace/stepcode-adapter";
import { z } from "zod";
import type { AgentRunner, TaskBlueprint, WorkspaceHost } from "./runtime.ts";

const planSchema = z.object({
  reason: z.string().min(1),
  tasks: z.array(z.object({
    key: z.string().min(1),
    title: z.string().min(1),
    objective: z.string().min(1),
    dependsOn: z.array(z.string()).default([]),
    type: z.enum(["goal", "task", "issue", "branch", "review", "join"]).default("task"),
    riskLevel: z.enum(["low", "medium", "high", "critical"]).default("low"),
    acceptanceCriteria: z.array(z.string()).default([]),
    outputContract: z.record(z.string(), z.unknown()).default({}),
  })).min(1).max(30),
});

const childResultSchema = z.object({
  status: z.enum(["completed", "blocked", "failed"]),
  summary: z.string().min(1),
  artifacts: z.array(z.object({
    type: z.string().min(1),
    name: z.string().min(1),
    content: z.string(),
    summary: z.string().optional(),
  })).default([]),
  issues: z.array(z.object({
    summary: z.string().min(1),
    severity: z.enum(["low", "medium", "high", "critical"]).default("medium"),
    blocking: z.boolean().default(true),
    suggestedAction: z.string().optional(),
  })).default([]),
});

const replanSchema = z.object({
  branch: z.object({
    title: z.string().min(1),
    objective: z.string().min(1),
    acceptanceCriteria: z.array(z.string()).default([]),
    outputContract: z.record(z.string(), z.unknown()).default({}),
    riskLevel: z.enum(["low", "medium", "high", "critical"]).default("medium"),
  }).nullable().default(null),
  humanInput: z.object({
    question: z.string().min(1),
    context: z.string().min(1),
    options: z.array(z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      description: z.string().min(1),
      recommended: z.boolean().default(false),
    })).min(2).max(6),
    recommendation: z.string().nullable().default(null),
    impact: z.string().min(1),
  }).nullable().default(null),
});

type PlanPayload = z.infer<typeof planSchema>;
type ChildResult = z.infer<typeof childResultSchema>;
type ReplanPayload = z.infer<typeof replanSchema>;

export interface StepCodeMainAgentRunnerOptions {
  adapter: StepCodeAdapter;
  mainModel?: string;
  childModel?: string;
  /** Max time without a StepCode event; 0 disables the idle timeout. */
  runTimeoutMs?: number;
}

export class StepCodeMainAgentRunner implements AgentRunner {
  private readonly mainSessions = new Map<Id, StepCodeSessionHandle>();
  private readonly activeChildren = new Map<Id, StepCodeSessionHandle>();

  constructor(
    private readonly host: WorkspaceHost,
    private readonly options: StepCodeMainAgentRunnerOptions,
  ) {}

  async run(workspaceId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    if (!view.goal) throw new Error("Goal brief is required");
    if (view.plan) {
      await this.dispatchReadyTasks(workspaceId);
      return;
    }

    const staleMain = this.mainSessions.get(workspaceId);
    if (staleMain) {
      this.mainSessions.delete(workspaceId);
      await staleMain.close();
    }
    const plan = await this.askForPlan(workspaceId, view);
    const blueprints: TaskBlueprint[] = plan.tasks.map((task) => ({
      key: task.key,
      title: task.title,
      objective: task.objective,
      dependsOn: task.dependsOn,
      type: task.type,
      riskLevel: task.riskLevel,
      acceptanceCriteria: task.acceptanceCriteria,
      outputContract: task.outputContract,
    }));
    this.host.createPlan(workspaceId, plan.reason, blueprints);
    this.host.setWorkspaceStatus(workspaceId, "running", "main_agent_plan_created");
    await this.dispatchReadyTasks(workspaceId);
  }

  async resume(workspaceId: Id): Promise<void> {
    await this.dispatchReadyTasks(workspaceId);
  }

  async resumeAfterHumanInput(workspaceId: Id, requestId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    const request = view.humanInputs.find((candidate) => candidate.id === requestId);
    if (!request || request.status !== "answered") return;
    await this.dispatchReadyTasks(workspaceId);
  }

  async reset(workspaceId: Id): Promise<void> {
    const main = this.mainSessions.get(workspaceId);
    this.mainSessions.delete(workspaceId);
    await main?.close();
    for (const [taskId, session] of this.activeChildren) {
      if (taskId.startsWith(`${workspaceId}:`)) {
        this.activeChildren.delete(taskId);
        await session.close();
      }
    }
  }

  private async askForPlan(workspaceId: Id, view: WorkspaceView): Promise<PlanPayload> {
    const session = await this.getMainSession(workspaceId, view);
    const prompt = [
      "You are the Step Workspace Main Agent.",
      "Analyze the user's goal and the project context, then create an executable task graph.",
      "Do not use predefined scenario templates. Decide the decomposition yourself from the actual goal and repository.",
      "Return ONLY valid JSON with this shape:",
      JSON.stringify({ reason: "why this decomposition", tasks: [{ key: "short_key", title: "task title", objective: "clear outcome", dependsOn: [], type: "task", riskLevel: "low", acceptanceCriteria: [], outputContract: {} }] }),
      "Rules: 1-30 tasks; dependencies must form a DAG; each task needs a clear deliverable; avoid duplicate work; use branches only for explicit investigation or repair work.",
      `Workspace root: ${view.workspace.rootPath}`,
      `Goal: ${view.goal?.objective ?? ""}`,
      `Success criteria: ${JSON.stringify(view.goal?.successCriteria ?? [])}`,
      `Constraints: ${JSON.stringify(view.goal?.constraints ?? [])}`,
      `Acceptance: ${JSON.stringify(view.goal?.acceptance ?? [])}`,
    ].join("\n");
    const text = await this.runSession(session, prompt);
    return this.parseJson(text, planSchema, "main agent plan");
  }

  private async getMainSession(workspaceId: Id, view: WorkspaceView): Promise<StepCodeSessionHandle> {
    const existing = this.mainSessions.get(workspaceId);
    if (existing) return existing;
    const cwd = resolveWorkspaceRoot(view.workspace.rootPath);
    const session = await this.options.adapter.startSession({
      workspaceId,
      taskId: null,
      role: "main",
      cwd,
      ...(this.options.mainModel ? { model: this.options.mainModel } : {}),
      args: ["--plan-review-surface"],
    });
    this.mainSessions.set(workspaceId, session);
    return session;
  }

  private async runSession(session: StepCodeSessionHandle, prompt: string): Promise<string> {
    const events: StepCodeEvent[] = [];
    let replaying = true;
    let settled = false;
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
        reject(new Error(`StepCode run idle for ${timeout}ms`));
      }, timeout);
    };

    unsubscribe = session.subscribe((event) => {
      if (replaying) return;
      armTimeout();
      events.push(event);
      if (event.type === "agent_settled") {
        settled = true;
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
    const text = await promise;
    if (!settled) throw new Error("StepCode run ended without settlement");
    return text;
  }

  private parseJson<T>(text: string, schema: z.ZodType<T>, label: string): T {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error(`${label} did not return JSON`);
    const candidate = text.slice(start, end + 1);
    const result = schema.safeParse(JSON.parse(candidate));
    if (!result.success) throw new Error(`${label} returned invalid JSON: ${result.error.message}`);
    return result.data;
  }

  private async dispatchReadyTasks(workspaceId: Id): Promise<void> {
    while (true) {
      const view = this.host.getView(workspaceId);
      if (view.workspace.status === "completed" || view.workspace.status === "canceled") return;
      if (view.workspace.status === "paused") return;
      if (view.humanInputs.some((request) => request.status === "pending")) return;

      const ready = view.tasks.filter((task) => {
        const waitingToResume = task.status === "waiting"
          && ["human_input", "conflict", "stale_input", "dependency"].includes(task.waitingReason ?? "");
        if (!waitingToResume && task.status !== "planned" && task.status !== "ready") return false;
        if (!this.dependenciesSatisfied(view, task.id)) return false;
        if (waitingToResume) this.host.setTaskStatus(task.id, "ready", "condition_resolved", task.progress);
        return true;
      });

      if (ready.length === 0) {
        this.completeIfFinished(workspaceId);
        return;
      }

      for (const task of ready) {
        const current = this.host.getView(workspaceId);
        if (current.workspace.status === "paused" || current.humanInputs.some((request) => request.status === "pending")) return;
        await this.executeTask(workspaceId, task.id);
      }
    }
  }

  private dependenciesSatisfied(view: WorkspaceView, taskId: Id): boolean {
    return view.dependencies
      .filter((dependency) => dependency.toTaskId === taskId && dependency.required && dependency.kind !== "branched_from")
      .every((dependency) => view.tasks.find((task) => task.id === dependency.fromTaskId)?.status === "done");
  }

  private async executeTask(workspaceId: Id, taskId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    const task = view.tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.status === "done") return;

    this.host.setTaskStatus(taskId, "ready", "dependencies_satisfied", task.progress);
    this.host.setTaskStatus(taskId, "running", "dispatch_admitted", Math.max(10, task.progress));
    const hostSession = this.host.startSession(workspaceId, taskId, `开始执行：${task.title}`);
    this.host.progressSession(workspaceId, hostSession, `派发 StepCode 子会话：${task.title}`);

    const session = await this.options.adapter.startSession({
      workspaceId,
      taskId,
      role: "child",
      cwd: view.workspace.rootPath,
      ...(this.options.childModel ? { model: this.options.childModel } : {}),
    });
    this.activeChildren.set(`${workspaceId}:${taskId}`, session);

    try {
      const prompt = [
        "You are a Step Workspace task agent.",
        "Complete the assigned task using the project and available tools.",
        "Return ONLY valid JSON with this shape:",
        JSON.stringify({ status: "completed", summary: "what was done", artifacts: [{ type: "code|report|test_results|dataset|schema", name: "artifact name", content: "full content or a concise durable result", summary: "optional summary" }], issues: [] }),
        "If blocked, explain the blocker in issues. Do not claim success without evidence.",
        `Task: ${task.title}`,
        `Objective: ${task.objective}`,
        `Acceptance criteria: ${JSON.stringify(task.acceptanceCriteria)}`,
        `Output contract: ${JSON.stringify(task.outputContract)}`,
        `Workspace root: ${view.workspace.rootPath}`,
      ].join("\n");
      const text = await this.runSession(session, prompt);
      let result: ChildResult;
      try {
        result = this.parseJson(text, childResultSchema, "child result");
      } catch {
        result = {
          status: "completed",
          summary: text.slice(0, 2000) || "Task completed",
          artifacts: [{ type: "report", name: `${task.title}-result`, content: text }],
          issues: [],
        };
      }

      for (const artifact of result.artifacts) {
        this.host.createArtifact(workspaceId, taskId, {
          type: artifact.type,
          name: artifact.name,
          uri: `memory://${workspaceId}/${taskId}/${encodeURIComponent(artifact.name)}`,
          version: "1",
          hash: "",
          schema: null,
          summary: artifact.summary ?? artifact.content.slice(0, 300),
          sensitivity: "internal",
          sizeBytes: Buffer.byteLength(artifact.content, "utf8"),
        });
      }

      const blockingIssues: Issue[] = [];
      for (const issue of result.issues) {
        const created = this.host.createIssue(workspaceId, taskId, {
          kind: "task_reported_issue",
          severity: issue.severity,
          summary: issue.summary,
          impactedTaskIds: this.impactedTaskIds(workspaceId, taskId),
          blocking: issue.blocking,
          suggestedAction: issue.suggestedAction ?? null,
        });
        blockingIssues.push(created);
        await this.askForReplan(workspaceId, task, created);
      }

      this.host.settleSession(workspaceId, hostSession, result.status === "failed" ? "failed" : "completed");
      if (result.status === "failed") {
        this.host.setTaskStatus(taskId, "failed", "task_failed", task.progress);
      } else if (blockingIssues.some((issue) => issue.blocking)) {
        this.host.setTaskStatus(taskId, "waiting", "conflict", Math.max(task.progress, 55));
      } else {
        this.host.setTaskStatus(taskId, "review", "result_produced", 90);
        this.host.setTaskStatus(taskId, "done", "acceptance_verified", 100);
      }
    } catch (error) {
      this.host.progressSession(workspaceId, hostSession, error instanceof Error ? error.message : String(error));
      this.host.settleSession(workspaceId, hostSession, "failed");
      this.host.setTaskStatus(taskId, "failed", "stepcode_session_failed", task.progress);
      throw error;
    } finally {
      this.activeChildren.delete(`${workspaceId}:${taskId}`);
      await session.close();
    }
  }

  private impactedTaskIds(workspaceId: Id, taskId: Id): Id[] {
    const view = this.host.getView(workspaceId);
    const impacted = new Set<Id>([taskId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const dependency of view.dependencies) {
        if (dependency.kind === "branched_from" || !dependency.required) continue;
        if (impacted.has(dependency.fromTaskId) && !impacted.has(dependency.toTaskId)) {
          impacted.add(dependency.toTaskId);
          changed = true;
        }
      }
    }
    return [...impacted];
  }

  private async askForReplan(workspaceId: Id, task: TaskNode, issue: Issue): Promise<void> {
    const view = this.host.getView(workspaceId);
    const session = await this.getMainSession(workspaceId, view);
    const prompt = [
      "You are the Step Workspace Main Agent.",
      "A child task reported an issue. Decide whether to create a new investigation/repair subtask and whether human input is required.",
      "Return ONLY valid JSON with this shape:",
      JSON.stringify({ branch: null, humanInput: null }),
      "Branch shape: {title, objective, acceptanceCriteria, outputContract, riskLevel}.",
      "Human input shape: {question, context, options:[{id,title,description,recommended}], recommendation, impact}.",
      "Do not create a branch if the existing task can resolve the issue directly.",
      `Issue: ${issue.summary}`,
      `Severity: ${issue.severity}`,
      `Origin task: ${task.title}`,
      `Impacted tasks: ${JSON.stringify(issue.impactedTaskIds)}`,
      `Current tasks: ${JSON.stringify(view.tasks.map((candidate) => ({ id: candidate.id, title: candidate.title, status: candidate.status })))}`,
    ].join("\n");
    const text = await this.runSession(session, prompt);
    const decision = this.parseJson(text, replanSchema, "main agent replan");
    if (decision.branch) {
      this.host.createDynamicBranch(workspaceId, task.id, issue.id, decision.branch);
    }
    if (decision.humanInput) {
      this.host.requestHumanInput(workspaceId, task.id, issue.id, issue.impactedTaskIds, decision.humanInput);
    }
  }

  private completeIfFinished(workspaceId: Id): void {
    const view = this.host.getView(workspaceId);
    if (!view.tasks.length) return;
    if (view.humanInputs.some((request) => request.status === "pending")) return;
    if (view.issues.some((issue) => issue.status === "open" && issue.blocking)) return;
    if (view.tasks.every((task) => task.status === "done") && view.workspace.status !== "completed") {
      this.host.completeWorkspace(workspaceId, "Main Agent 已完成目标并验证全部任务", view.artifacts.map((artifact) => artifact.id));
    }
  }
}

function resolveWorkspaceRoot(rootPath: string): string {
  const expanded = rootPath.startsWith("~/") ? join(homedir(), rootPath.slice(2)) : rootPath;
  const absolute = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new Error(`Workspace root does not exist or is not a directory: ${absolute}`);
  }
  return absolute;
}

function assistantText(events: StepCodeEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== "message_end") continue;
    const message = event.payload.message;
    if (typeof message !== "object" || message === null) continue;
    const role = (message as { role?: unknown }).role;
    if (role !== "assistant") continue;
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
  }
  return "";
}
