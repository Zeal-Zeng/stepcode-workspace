import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  StartSessionOptions,
  StepCodeAdapter,
  StepCodeCommand,
  StepCodeEvent,
  StepCodeSessionHandle,
} from "@step-workspace/stepcode-adapter";
import { InMemoryWorkspaceRepository } from "../src/repository.ts";
import { StepCodeMainAgentRunner } from "../src/stepcode-main-agent-runner.ts";
import { WorkspaceRuntime, type AgentRunner } from "../src/runtime.ts";

const plan = {
  reason: "Agent-designed plan for an arbitrary CLI goal",
  tasks: [
    {
      key: "design",
      title: "Design the output contract",
      objective: "Decide the JSON shape from the goal",
      dependsOn: [],
      type: "task",
      riskLevel: "low",
      acceptanceCriteria: ["Contract documented"],
      outputContract: {},
    },
    {
      key: "implement",
      title: "Implement the contract",
      objective: "Write the implementation",
      dependsOn: ["design"],
      type: "task",
      riskLevel: "medium",
      acceptanceCriteria: ["Implementation works"],
      outputContract: {},
    },
  ],
};

const childResult = {
  status: "completed",
  summary: "Task completed with evidence",
  artifacts: [{ type: "report", name: "task-result", content: "done" }],
  issues: [],
};

class ScriptedSession implements StepCodeSessionHandle {
  constructor(
    readonly id: string,
    private readonly response: unknown,
    private readonly events: StepCodeEvent[],
  ) {}

  async send(_command: StepCodeCommand): Promise<void> {
    this.events.push({ type: "agent_start", payload: {} });
    this.events.push({
      type: "message_end",
      payload: { message: { role: "assistant", content: JSON.stringify(this.response) } },
    });
    this.events.push({ type: "agent_settled", payload: {} });
    for (const event of [...this.events]) {
      for (const listener of this.listeners) listener(event);
    }
    this.events.length = 0;
  }

  private readonly listeners = new Set<(event: StepCodeEvent) => void>();

  subscribe(listener: (event: StepCodeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

class ScriptedAdapter implements StepCodeAdapter {
  readonly name = "scripted";
  private counter = 0;

  async startSession(options: StartSessionOptions): Promise<StepCodeSessionHandle> {
    const response = options.role === "main" ? plan : childResult;
    return new ScriptedSession(`scripted-${++this.counter}`, response, []);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "scripted-1" };
  }
}

function createRuntime(): { runtime: WorkspaceRuntime; runner: StepCodeMainAgentRunner } {
  const repository = new InMemoryWorkspaceRepository();
  let activeRunner: AgentRunner;
  const runtime = new WorkspaceRuntime(repository, {
    run: async (id) => activeRunner.run(id),
    resume: async (id) => activeRunner.resume(id),
    resumeAfterHumanInput: async (id, requestId) => activeRunner.resumeAfterHumanInput(id, requestId),
  });
  const runner = new StepCodeMainAgentRunner(runtime, { adapter: new ScriptedAdapter(), runTimeoutMs: 1000 });
  activeRunner = runner;
  return { runtime, runner };
}

describe("StepCodeMainAgentRunner", () => {
  it("uses the main agent plan instead of a scenario template", async () => {
    const { runtime } = createRuntime();
    const rootPath = mkdtempSync(join(tmpdir(), "step-workspace-agent-test-"));
    try {
      const workspace = runtime.createWorkspace({ name: "Arbitrary CLI", rootPath });
      runtime.setGoal(workspace.workspace.id, {
        objective: "Build an arbitrary CLI feature that is not a warehouse or analysis case",
        acceptance: ["Works"],
      });

      const run = await runtime.run(workspace.workspace.id);
      const view = runtime.getView(workspace.workspace.id);

      expect(run.taskIds).toHaveLength(2);
      expect(view.plan?.reason).toBe(plan.reason);
      expect(view.tasks.map((task) => task.title)).toEqual(["Design the output contract", "Implement the contract"]);
      expect(view.tasks.some((task) => task.title.includes("DWD"))).toBe(false);
      expect(view.workspace.status).toBe("completed");
      expect(view.tasks.every((task) => task.status === "done")).toBe(true);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});
