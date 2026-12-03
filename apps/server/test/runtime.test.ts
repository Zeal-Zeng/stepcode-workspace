import { describe, expect, it } from "vitest";
import { InMemoryWorkspaceRepository } from "../src/repository.ts";
import { WorkspaceRuntime, type AgentRunner } from "../src/runtime.ts";
import { SimulatedAgentRunner } from "../src/simulated-agent-runner.ts";
import { assertTaskTransition, assertWorkspaceTransition } from "../src/state-machine.ts";

function createRuntime(): WorkspaceRuntime {
  const repository = new InMemoryWorkspaceRepository();
  let activeRunner: AgentRunner;
  const runtime = new WorkspaceRuntime(repository, {
    run: async (id) => activeRunner.run(id),
    resume: async (id) => activeRunner.resume(id),
    resumeAfterHumanInput: async (id, requestId) => activeRunner.resumeAfterHumanInput(id, requestId),
  });
  activeRunner = new SimulatedAgentRunner(runtime);
  return runtime;
}

async function createWorkspaceWithGoal(runtime: WorkspaceRuntime): Promise<string> {
  const workspace = runtime.createWorkspace({ name: "订单数仓", rootPath: "/tmp/order-warehouse" });
  runtime.setGoal(workspace.workspace.id, {
    objective: "构建订单数仓并完成质量验证",
    successCriteria: ["DWD 主键唯一", "质量报告通过"],
    constraints: ["不修改 ODS", "不访问生产环境"],
    acceptance: ["交付 Schema、DWD、质量报告"],
  });
  return workspace.workspace.id;
}

describe("task and workspace state machines", () => {
  it("allows documented transitions and rejects invalid ones", () => {
    expect(() => assertTaskTransition("running", "waiting")).not.toThrow();
    expect(() => assertTaskTransition("waiting", "ready")).not.toThrow();
    expect(() => assertTaskTransition("review", "done")).not.toThrow();
    expect(() => assertTaskTransition("done", "running")).toThrow(/Cannot transition task/);
    expect(() => assertWorkspaceTransition("running", "paused")).not.toThrow();
    expect(() => assertWorkspaceTransition("paused", "running")).not.toThrow();
    expect(() => assertWorkspaceTransition("completed", "running")).toThrow(/Cannot transition workspace/);
  });
});

describe("SimulatedAgentRunner", () => {
  it("creates a dynamic fix branch, waits for human input, then completes with Plan v2", async () => {
    const runtime = createRuntime();
    const workspaceId = await createWorkspaceWithGoal(runtime);

    const run = await runtime.run(workspaceId);
    const waiting = runtime.getView(workspaceId);

    expect(run.planVersionId).toBe(waiting.plan?.id);
    expect(waiting.plan?.version).toBe(1);
    expect(waiting.workspace.status).toBe("waiting_for_human");
    expect(waiting.tasks).toHaveLength(6);
    expect(waiting.tasks.find((task) => task.title.includes("Schema"))?.status).toBe("done");
    expect(waiting.tasks.find((task) => task.title.includes("ODS"))?.status).toBe("done");
    expect(waiting.tasks.find((task) => task.title.includes("DWD"))?.status).toBe("waiting");
    expect(waiting.issues).toHaveLength(1);
    expect(waiting.issues[0]?.summary).toBe("订单主键重复");
    expect(waiting.branches).toHaveLength(1);
    expect(waiting.tasks.find((task) => task.id === waiting.branches[0]?.taskId)?.type).toBe("branch");
    const schemaTask = waiting.tasks.find((task) => task.title.includes("Schema"))!;
    const odsTask = waiting.tasks.find((task) => task.title.includes("接入 ODS"))!;
    expect(waiting.dependencies).toContainEqual(expect.objectContaining({
      fromTaskId: schemaTask.id,
      toTaskId: odsTask.id,
      kind: "depends_on",
    }));
    expect(runtime.getEvents(workspaceId).some((event) =>
      event.type === "task.created" && String(event.payload.reason).includes("动态创建 fix branch"),
    )).toBe(true);

    const request = waiting.humanInputs[0]!;
    const completed = await runtime.answerHumanInput(workspaceId, request.id, { optionId: "latest" });

    expect(completed.workspace.status).toBe("completed");
    expect(completed.plan?.version).toBe(2);
    expect(completed.tasks).toHaveLength(6);
    expect(completed.tasks.every((task) => task.status === "done")).toBe(true);
    expect(completed.issues[0]?.status).toBe("resolved");
    expect(completed.branches[0]?.status).toBe("merged");
    expect(completed.humanInputs[0]?.status).toBe("answered");
    expect(completed.decisions[0]?.source).toBe("human");
    expect(completed.artifacts.some((artifact) => artifact.name === "dwd_order.sql" && artifact.version === "2")).toBe(true);
    expect(completed.artifacts.some((artifact) => artifact.name === "quality_report")).toBe(true);

    const events = runtime.getEvents(workspaceId);
    expect(events.map((event) => event.sequence)).toEqual(events.map((_event, index) => index + 1));
    expect(events.at(-1)?.type).toBe("workspace.completed");
    expect((events[0]?.payload.workspace as { status: string }).status).toBe("draft");
    expect(events.filter((event) => event.type === "task.created")).toHaveLength(6);
  });

  it("supports pause, resume while waiting, and reset", async () => {
    const runtime = createRuntime();
    const workspaceId = await createWorkspaceWithGoal(runtime);
    await runtime.run(workspaceId);

    expect(runtime.pause(workspaceId).workspace.status).toBe("paused");
    expect((await runtime.resume(workspaceId)).workspace.status).toBe("waiting_for_human");
    expect(runtime.reset(workspaceId).workspace.status).toBe("draft");

    const reset = runtime.getView(workspaceId);
    expect(reset.tasks).toHaveLength(0);
    expect(reset.plan).toBeNull();
    expect(reset.humanInputs).toHaveLength(0);
  });

  it("rejects duplicate human answers", async () => {
    const runtime = createRuntime();
    const workspaceId = await createWorkspaceWithGoal(runtime);
    await runtime.run(workspaceId);
    const request = runtime.getView(workspaceId).humanInputs[0]!;
    await runtime.answerHumanInput(workspaceId, request.id, { optionId: "latest" });
    await expect(runtime.answerHumanInput(workspaceId, request.id, { optionId: "all" })).rejects.toThrow(/already been answered/);
  });

  it("marks the workspace failed when the agent run throws", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const runtime = new WorkspaceRuntime(repository, {
      run: async () => { throw new Error("boom"); },
      resume: async () => {},
      resumeAfterHumanInput: async () => {},
    });
    const workspace = runtime.createWorkspace({ name: "Failure", rootPath: "/tmp/failure" });
    runtime.setGoal(workspace.workspace.id, { objective: "Trigger a failure" });

    await expect(runtime.run(workspace.workspace.id)).rejects.toThrow("boom");
    expect(runtime.getView(workspace.workspace.id).workspace.status).toBe("failed");
  });

  it("restarts a completed workspace while preserving the goal", async () => {
    const runtime = createRuntime();
    const workspaceId = await createWorkspaceWithGoal(runtime);
    await runtime.run(workspaceId);
    const request = runtime.getView(workspaceId).humanInputs[0]!;
    await runtime.answerHumanInput(workspaceId, request.id, { optionId: "latest" });
    expect(runtime.getView(workspaceId).workspace.status).toBe("completed");

    const rerun = await runtime.run(workspaceId);
    const view = runtime.getView(workspaceId);
    expect(rerun.taskIds).toHaveLength(5);
    expect(view.workspace.status).toBe("waiting_for_human");
    expect(view.plan?.version).toBe(1);
    expect(view.goal?.objective).toContain("订单数仓");
  });

  it("uses an analysis plan for analysis goals instead of the DWD script", async () => {
    const runtime = createRuntime();
    const workspace = runtime.createWorkspace({ name: "订单分析", rootPath: "/tmp/order-analysis" });
    runtime.setGoal(workspace.workspace.id, {
      objective: "分析最近订单下滑的原因，拆解趋势和渠道表现",
      acceptance: ["输出趋势报告", "输出渠道归因"],
    });

    await runtime.run(workspace.workspace.id);
    const waiting = runtime.getView(workspace.workspace.id);
    expect(waiting.tasks.map((task) => task.title)).toEqual([
      "提取分析数据集",
      "检查数据质量",
      "分析趋势变化",
      "分析渠道表现",
      "汇总分析结论",
      "缺失渠道数据补查支线",
    ]);
    expect(waiting.tasks.some((task) => task.title.includes("DWD"))).toBe(false);
    expect(waiting.humanInputs[0]?.question).toContain("缺少渠道字段");
    expect(waiting.workspace.status).toBe("waiting_for_human");

    const completed = await runtime.answerHumanInput(workspace.workspace.id, waiting.humanInputs[0]!.id, { optionId: "continue" });
    expect(completed.workspace.status).toBe("completed");
    expect(completed.plan?.version).toBe(2);
    expect(completed.tasks.every((task) => task.status === "done")).toBe(true);
    expect(completed.artifacts.some((artifact) => artifact.name === "final_analysis")).toBe(true);
    expect(completed.artifacts.some((artifact) => artifact.name === "dwd_order.sql")).toBe(false);
  });

  it("uses a generic software plan for non-warehouse and non-analysis goals", async () => {
    const runtime = createRuntime();
    const workspace = runtime.createWorkspace({ name: "导出功能", rootPath: "/tmp/export-feature" });
    runtime.setGoal(workspace.workspace.id, {
      objective: "为系统增加导出功能并补齐测试",
      acceptance: ["功能可用", "测试通过"],
    });

    const run = await runtime.run(workspace.workspace.id);
    const completed = runtime.getView(workspace.workspace.id);
    expect(run.taskIds).toHaveLength(5);
    expect(completed.workspace.status).toBe("completed");
    expect(completed.tasks.map((task) => task.title)).toContain("实现核心功能");
    expect(completed.tasks.map((task) => task.title)).toContain("运行测试验证");
    expect(completed.tasks.some((task) => task.title.includes("DWD"))).toBe(false);
    expect(completed.branches[0]?.status).toBe("merged");
    expect(completed.artifacts.some((artifact) => artifact.name === "test_results")).toBe(true);
  });
});
