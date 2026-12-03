// Test/offline fallback only. Product planning is owned by StepCodeMainAgentRunner.
import type { Artifact, Id, Session, TaskNode, WorkspaceView } from "@step-workspace/contracts";
import type { AgentRunner, WorkspaceHost } from "./runtime.ts";

type Scenario = "warehouse" | "analysis" | "generic";

function detectScenario(goal: string): Scenario {
  if (/数仓|warehouse|dwd|ods|dim|事实表|etl|订单.*(?:代码|开发)/iu.test(goal)) return "warehouse";
  if (/分析|analytics|趋势|渠道|用户研究|数据报告|下滑|增长/iu.test(goal)) return "analysis";
  return "generic";
}

export class SimulatedAgentRunner implements AgentRunner {
  constructor(private readonly host: WorkspaceHost) {}

  async run(workspaceId: Id): Promise<void> {
    const current = this.host.getView(workspaceId);
    if (current.plan) {
      await this.resume(workspaceId);
      return;
    }
    const scenario = detectScenario(current.goal?.objective ?? "");
    if (scenario === "analysis") return this.runAnalysis(workspaceId);
    if (scenario === "generic") return this.runGeneric(workspaceId);
    return this.runWarehouse(workspaceId);
  }

  private async runWarehouse(workspaceId: Id): Promise<void> {
    const current = this.host.getView(workspaceId);
    const { tasks } = this.host.createPlan(workspaceId, "initial decomposition", [
      {
        key: "schema",
        title: "确认 ODS Schema",
        objective: "确认订单源表字段、主键与更新时间语义",
        acceptanceCriteria: ["字段完整", "主键明确"],
        outputContract: { artifacts: [{ type: "schema", name: "ods_order_schema", required: true }] },
      },
      {
        key: "ods",
        title: "接入 ODS 订单数据",
        objective: "模拟接入 ODS 订单表并登记数据产物",
        dependsOn: ["schema"],
        acceptanceCriteria: ["ODS 接入完成", "Schema 可追溯"],
        outputContract: { artifacts: [{ type: "dataset", name: "ods_order", required: true }] },
      },
      {
        key: "dwd",
        title: "构建 DWD 订单事实表",
        objective: "从 ODS 构建 DWD 订单事实表并执行主键质量检查",
        dependsOn: ["ods"],
        riskLevel: "medium",
        acceptanceCriteria: ["主键唯一", "金额校验通过", "质量检查通过"],
        outputContract: { artifacts: [{ type: "code", name: "dwd_order.sql", required: true }] },
      },
      {
        key: "quality",
        title: "执行数据质量验证",
        objective: "验证 DWD 主键、金额与行数并生成质量报告",
        dependsOn: ["dwd"],
        acceptanceCriteria: ["质量检查通过", "无阻塞问题"],
        outputContract: { artifacts: [{ type: "report", name: "quality_report", required: true }] },
      },
      {
        key: "summary",
        title: "汇总数仓交付结果",
        objective: "汇总 Schema、模型、质量报告与人工决策",
        dependsOn: ["quality"],
        acceptanceCriteria: ["交付物完整", "结论有证据"],
        outputContract: { artifacts: [{ type: "report", name: "delivery_summary", required: true }] },
      },
    ]);
    this.host.setWorkspaceStatus(workspaceId, "running", "scenario_started");
    const schema = this.requireTask(tasks, "schema");
    const ods = this.requireTask(tasks, "接入 ODS 订单数据");
    const dwd = this.requireTask(tasks, "dwd");
    this.executeTask(workspaceId, schema, (task) => this.produceArtifact(workspaceId, task, {
      type: "schema",
      name: "ods_order_schema",
      uri: `memory://${workspaceId}/schemas/ods_order.json`,
      version: "1",
      hash: "",
      schema: { primaryKey: ["order_id"], fields: ["order_id", "amount", "updated_at"] },
      summary: "ODS 订单 Schema",
      sensitivity: "internal",
      sizeBytes: 256,
    }));
    this.executeTask(workspaceId, ods, (task) => this.produceArtifact(workspaceId, task, {
      type: "dataset",
      name: "ods_order",
      uri: `memory://${workspaceId}/datasets/ods_order`,
      version: "1",
      hash: "",
      schema: { primaryKey: ["order_id"], rowCount: 1000 },
      summary: "模拟 ODS 订单数据，包含 3 个重复主键",
      sensitivity: "internal",
      sizeBytes: 4096,
    }));
    this.startDwdAndWaitForHuman(workspaceId, dwd);
  }

  async resume(workspaceId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    if (view.workspace.status === "completed") return;
    const scenario = detectScenario(view.goal?.objective ?? "");
    if (scenario === "analysis") return this.resumeAnalysis(workspaceId);
    if (scenario === "generic") return this.resumeGeneric(workspaceId);
    const pending = view.humanInputs.find((request) => request.status === "pending");
    if (pending) {
      this.host.setWorkspaceStatus(workspaceId, "waiting_for_human", "human_input");
      return;
    }
    const answered = view.humanInputs.find((request) => request.status === "answered");
    if (answered && view.branches.some((branch) => branch.status !== "merged")) {
      await this.resumeAfterHumanInput(workspaceId, answered.id);
      return;
    }
    const dwd = view.tasks.find((task) => task.title.includes("DWD"));
    if (dwd && dwd.status !== "done" && !view.issues.length) {
      this.startDwdAndWaitForHuman(workspaceId, dwd);
      return;
    }
    for (const task of view.tasks) {
      if (task.status !== "done") this.executeRemainingTask(workspaceId, task);
    }
    if (this.host.getView(workspaceId).workspace.status !== "completed") {
      const artifacts = this.host.getView(workspaceId).artifacts;
      this.host.completeWorkspace(workspaceId, "数仓任务已完成并通过质量验证", artifacts.map((artifact) => artifact.id));
    }
  }

  async resumeAfterHumanInput(workspaceId: Id, requestId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    const request = view.humanInputs.find((candidate) => candidate.id === requestId);
    if (!request || request.status !== "answered") return;
    const scenario = detectScenario(view.goal?.objective ?? "");
    if (scenario === "analysis") return this.resumeAnalysisAfterHumanInput(workspaceId, requestId);
    const branch = view.branches.find((candidate) => candidate.issueId && candidate.status !== "merged");
    const branchTask = branch ? view.tasks.find((task) => task.id === branch.taskId) : undefined;
    if (branch && branchTask) {
      this.executeTask(workspaceId, branchTask, (task) => this.produceArtifact(workspaceId, task, {
        type: "code",
        name: "dwd_order_dedup.sql",
        uri: `memory://${workspaceId}/sql/dwd_order_dedup.sql`,
        version: "1",
        hash: "",
        schema: { strategy: request.answer?.optionId ?? "latest" },
        summary: "重复主键清洗规则 SQL",
        sensitivity: "internal",
        sizeBytes: 512,
      }));
      const artifact = this.host.getView(workspaceId).tasks.find((task) => task.id === branchTask.id)?.artifactIds[0];
      this.host.mergeBranch(workspaceId, branch.id, artifact ? [artifact] : []);
    }
    const dwd = view.tasks.find((task) => task.title.includes("DWD"));
    if (dwd && dwd.status !== "done") {
      this.host.setTaskStatus(dwd.id, "ready", "human_input_answered", dwd.progress);
      this.executeTask(workspaceId, dwd, (task) => this.produceArtifact(workspaceId, task, {
        type: "code",
        name: "dwd_order.sql",
        uri: `memory://${workspaceId}/sql/dwd_order.sql`,
        version: "2",
        hash: "",
        schema: { primaryKey: ["order_id"], dedupStrategy: request.answer?.optionId ?? "latest" },
        summary: "应用人工决策后的 DWD 订单模型",
        sensitivity: "internal",
        sizeBytes: 1024,
      }));
    }
    const quality = view.tasks.find((task) => task.title.includes("质量"));
    if (quality && quality.status !== "done") {
      this.executeRemainingTask(workspaceId, quality);
    }
    const summary = view.tasks.find((task) => task.title.includes("汇总"));
    if (summary && summary.status !== "done") {
      this.executeRemainingTask(workspaceId, summary);
    }
    const finalView = this.host.getView(workspaceId);
    this.host.completeWorkspace(workspaceId, "重复主键问题已按人工决策修复，DWD 与质量验证通过", finalView.artifacts.map((artifact) => artifact.id));
  }

  private async runAnalysis(workspaceId: Id): Promise<void> {
    const { tasks } = this.host.createPlan(workspaceId, "analysis decomposition", [
      {
        key: "extract",
        title: "提取分析数据集",
        objective: "从订单系统提取最近周期数据并登记 Dataset",
        acceptanceCriteria: ["数据集可读", "字段完整"],
        outputContract: { artifacts: [{ type: "dataset", name: "orders_dataset", required: true }] },
      },
      {
        key: "quality",
        title: "检查数据质量",
        objective: "检查缺失、重复和口径一致性",
        dependsOn: ["extract"],
        acceptanceCriteria: ["缺失可量化", "重复可定位"],
        outputContract: { artifacts: [{ type: "report", name: "data_quality_report", required: true }] },
      },
      {
        key: "trend",
        title: "分析趋势变化",
        objective: "按时间维度分析订单量、金额和转化变化",
        dependsOn: ["extract"],
        acceptanceCriteria: ["趋势有数据支撑", "标注异常点"],
        outputContract: { artifacts: [{ type: "report", name: "trend_report", required: true }] },
      },
      {
        key: "channel",
        title: "分析渠道表现",
        objective: "按渠道拆解订单下滑并识别主要贡献项",
        dependsOn: ["extract"],
        acceptanceCriteria: ["渠道贡献可量化", "结论有证据"],
        outputContract: { artifacts: [{ type: "report", name: "channel_report", required: true }] },
      },
      {
        key: "summary",
        title: "汇总分析结论",
        objective: "汇总质量、趋势和渠道结论并输出最终报告",
        dependsOn: ["quality", "trend", "channel"],
        acceptanceCriteria: ["结论完整", "限制条件明确"],
        outputContract: { artifacts: [{ type: "report", name: "final_analysis", required: true }] },
      },
    ]);
    this.host.setWorkspaceStatus(workspaceId, "running", "scenario_started");
    const extract = this.requireTask(tasks, "提取");
    this.executeTask(workspaceId, extract, (task) => this.produceArtifact(workspaceId, task, {
      type: "dataset",
      name: "orders_dataset",
      uri: `memory://${workspaceId}/datasets/orders`,
      version: "1",
      hash: "",
      schema: { rowCount: 50000, fields: ["order_id", "channel", "amount", "created_at"] },
      summary: "最近 30 天订单数据集，包含 2% 缺失渠道字段",
      sensitivity: "internal",
      sizeBytes: 8192,
    }));
    const quality = this.requireTask(tasks, "质量");
    this.startAnalysisAndWaitForHuman(workspaceId, quality, tasks);
  }

  private async resumeAnalysis(workspaceId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    const pending = view.humanInputs.find((request) => request.status === "pending");
    if (pending) {
      this.host.setWorkspaceStatus(workspaceId, "waiting_for_human", "human_input");
      return;
    }
    const answered = view.humanInputs.find((request) => request.status === "answered");
    if (answered && view.branches.some((branch) => branch.status !== "merged")) {
      await this.resumeAnalysisAfterHumanInput(workspaceId, answered.id);
      return;
    }
    for (const task of view.tasks) {
      if (task.status !== "done") this.executeAnalysisRemainingTask(workspaceId, task);
    }
    const finalView = this.host.getView(workspaceId);
    if (finalView.workspace.status !== "completed") {
      this.host.completeWorkspace(workspaceId, "数据分析完成，结论已标注数据限制", finalView.artifacts.map((artifact) => artifact.id));
    }
  }

  private async resumeAnalysisAfterHumanInput(workspaceId: Id, requestId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    const request = view.humanInputs.find((candidate) => candidate.id === requestId);
    if (!request || request.status !== "answered") return;
    const branch = view.branches.find((candidate) => candidate.status !== "merged");
    const branchTask = branch ? view.tasks.find((task) => task.id === branch.taskId) : undefined;
    if (branch && branchTask) {
      this.executeTask(workspaceId, branchTask, (task) => this.produceArtifact(workspaceId, task, {
        type: "report",
        name: "data_gap_investigation",
        uri: `memory://${workspaceId}/reports/data_gap.md`,
        version: "1",
        hash: "",
        schema: { missingChannelRatio: 0.02, impactedRows: 1000 },
        summary: "缺失渠道字段主要来自历史订单，影响约 2% 记录",
        sensitivity: "internal",
        sizeBytes: 512,
      }));
      const artifact = this.host.getView(workspaceId).tasks.find((task) => task.id === branchTask.id)?.artifactIds[0];
      this.host.mergeBranch(workspaceId, branch.id, artifact ? [artifact] : []);
    }
    for (const task of view.tasks) {
      if (task.status !== "done") this.executeAnalysisRemainingTask(workspaceId, task);
    }
    const finalView = this.host.getView(workspaceId);
    this.host.completeWorkspace(workspaceId, "分析完成：订单下滑主要由渠道结构变化导致，历史渠道缺失已标注", finalView.artifacts.map((artifact) => artifact.id));
  }

  private startAnalysisAndWaitForHuman(workspaceId: Id, quality: TaskNode, tasks: TaskNode[]): void {
    this.host.setTaskStatus(quality.id, "ready", "dependencies_satisfied", 0);
    this.host.setTaskStatus(quality.id, "running", "dispatch_admitted", 20);
    const session = this.host.startSession(workspaceId, quality.id, "检查订单数据质量");
    this.host.progressSession(workspaceId, session, "发现历史订单缺少渠道字段");
    const evidence = this.produceArtifact(workspaceId, quality, {
      type: "report",
      name: "data_quality_report",
      uri: `memory://${workspaceId}/quality/data_quality.json`,
      version: "1",
      hash: "",
      schema: { missingChannelRatio: 0.02, duplicateOrderIds: 0 },
      summary: "数据质量基本可分析，但 2% 历史订单缺少渠道",
      sensitivity: "internal",
      sizeBytes: 256,
    });
    const impactedTaskIds = tasks
      .filter((task) => /质量|趋势|渠道|汇总/u.test(task.title))
      .map((task) => task.id);
    const issue = this.host.createIssue(workspaceId, quality.id, {
      kind: "data_quality",
      severity: "medium",
      summary: "历史订单缺少渠道字段",
      evidence: [evidence.id],
      impactedTaskIds,
      blocking: true,
      suggestedAction: "create_investigation_branch",
    });
    const branch = this.host.createDynamicBranch(workspaceId, quality.id, issue.id, {
      title: "缺失渠道数据补查支线",
      objective: "定位渠道缺失来源并评估对结论的影响",
      acceptanceCriteria: ["缺失比例可量化", "影响范围明确"],
      outputContract: { artifacts: [{ type: "report", name: "data_gap_investigation", required: true }] },
      riskLevel: "medium",
    });
    this.host.progressSession(workspaceId, session, `Main Agent 动态创建子任务 ${branch.task.id}`);
    this.host.requestHumanInput(workspaceId, quality.id, issue.id, impactedTaskIds, {
      question: "历史订单缺少渠道字段，是否带 caveat 继续汇总？",
      context: "约 2% 历史订单无法归入具体渠道，但趋势和整体订单量分析不受影响。",
      options: [
        { id: "continue", title: "带 caveat 继续分析", description: "保留缺失桶，并在结论中标注 2% 数据限制", recommended: true },
        { id: "wait", title: "等待补数后再汇总", description: "暂停趋势、渠道和汇总任务，直到数据补齐", recommended: false },
      ],
      recommendation: "continue",
      impact: "影响渠道归因和最终结论的完整性",
      defaultBehavior: "pause_affected",
    });
    this.host.settleSession(workspaceId, session, "completed");
  }

  private async runGeneric(workspaceId: Id): Promise<void> {
    const { tasks } = this.host.createPlan(workspaceId, "software delivery decomposition", [
      {
        key: "research",
        title: "调研现有代码与需求",
        objective: "阅读相关模块、接口和测试，确定实现边界",
        acceptanceCriteria: ["相关文件已识别", "实现方案明确"],
        outputContract: { artifacts: [{ type: "report", name: "research_notes", required: true }] },
      },
      {
        key: "implement",
        title: "实现核心功能",
        objective: "完成功能代码并补充必要测试",
        dependsOn: ["research"],
        riskLevel: "medium",
        acceptanceCriteria: ["功能可实现", "测试覆盖核心路径"],
        outputContract: { artifacts: [{ type: "code", name: "implementation", required: true }] },
      },
      {
        key: "test",
        title: "运行测试验证",
        objective: "执行单元测试和回归测试",
        dependsOn: ["implement"],
        acceptanceCriteria: ["测试通过", "无回归"],
        outputContract: { artifacts: [{ type: "test_results", name: "test_results", required: true }] },
      },
      {
        key: "review",
        title: "代码审查",
        objective: "检查边界条件、异常处理和可维护性",
        dependsOn: ["test"],
        acceptanceCriteria: ["无阻塞问题", "审查意见已处理"],
        outputContract: { artifacts: [{ type: "report", name: "review_report", required: true }] },
      },
      {
        key: "delivery",
        title: "整理交付说明",
        objective: "汇总变更、测试和遗留风险",
        dependsOn: ["review"],
        acceptanceCriteria: ["交付物完整", "风险明确"],
        outputContract: { artifacts: [{ type: "report", name: "delivery_report", required: true }] },
      },
    ]);
    this.host.setWorkspaceStatus(workspaceId, "running", "scenario_started");
    const research = this.requireTask(tasks, "调研");
    this.executeTask(workspaceId, research, (task) => this.produceArtifact(workspaceId, task, {
      type: "report",
      name: "research_notes",
      uri: `memory://${workspaceId}/reports/research.md`,
      version: "1",
      hash: "",
      schema: { modules: ["api", "service", "tests"] },
      summary: "已定位相关模块、接口和测试入口",
      sensitivity: "internal",
      sizeBytes: 384,
    }));
    const implement = this.requireTask(tasks, "实现");
    this.startGenericAndCreateBranch(workspaceId, implement, tasks);
    const branch = this.host.getView(workspaceId).branches.find((candidate) => candidate.status !== "merged");
    const branchTask = branch ? this.host.getView(workspaceId).tasks.find((task) => task.id === branch.taskId) : undefined;
    if (branch && branchTask) {
      this.executeTask(workspaceId, branchTask, (task) => this.produceArtifact(workspaceId, task, {
        type: "code",
        name: "edge_case_fix",
        uri: `memory://${workspaceId}/code/edge_case_fix.patch`,
        version: "1",
        hash: "",
        schema: { edgeCases: ["empty_input", "invalid_permission"] },
        summary: "补充空输入和权限边界处理",
        sensitivity: "internal",
        sizeBytes: 256,
      }));
      const artifact = this.host.getView(workspaceId).tasks.find((task) => task.id === branchTask.id)?.artifactIds[0];
      this.host.mergeBranch(workspaceId, branch.id, artifact ? [artifact] : []);
    }
    const issue = this.host.getView(workspaceId).issues.find((candidate) => candidate.status === "open");
    if (issue) this.host.resolveIssue(workspaceId, issue.id, { resolution: "edge cases covered" });
    this.executeTask(workspaceId, implement, (task) => this.produceArtifact(workspaceId, task, {
      type: "code",
      name: "implementation",
      uri: `memory://${workspaceId}/code/implementation.patch`,
      version: "2",
      hash: "",
      schema: { files: ["api.ts", "service.ts", "tests.ts"] },
      summary: "核心功能实现，包含边界条件修复",
      sensitivity: "internal",
      sizeBytes: 1024,
    }));
    for (const task of tasks) {
      if (task.status !== "done" && task.id !== research.id && task.id !== implement.id) {
        this.executeGenericRemainingTask(workspaceId, task);
      }
    }
    const finalView = this.host.getView(workspaceId);
    this.host.completeWorkspace(workspaceId, "功能研发完成，测试和审查均通过", finalView.artifacts.map((artifact) => artifact.id));
  }

  private async resumeGeneric(workspaceId: Id): Promise<void> {
    const view = this.host.getView(workspaceId);
    for (const task of view.tasks) {
      if (task.status !== "done") this.executeGenericRemainingTask(workspaceId, task);
    }
    const finalView = this.host.getView(workspaceId);
    if (finalView.workspace.status !== "completed") {
      this.host.completeWorkspace(workspaceId, "通用研发任务已完成", finalView.artifacts.map((artifact) => artifact.id));
    }
  }

  private startGenericAndCreateBranch(workspaceId: Id, implement: TaskNode, tasks: TaskNode[]): void {
    this.host.setTaskStatus(implement.id, "ready", "dependencies_satisfied", 0);
    this.host.setTaskStatus(implement.id, "running", "dispatch_admitted", 25);
    const session = this.host.startSession(workspaceId, implement.id, "实现核心功能");
    this.host.progressSession(workspaceId, session, "发现空输入和权限边界需要额外处理");
    this.produceArtifact(workspaceId, implement, {
      type: "code",
      name: "implementation",
      uri: `memory://${workspaceId}/code/implementation.patch`,
      version: "1",
      hash: "",
      schema: { files: ["api.ts", "service.ts"] },
      summary: "核心实现初版，边界条件尚未覆盖",
      sensitivity: "internal",
      sizeBytes: 768,
    });
    const impactedTaskIds = tasks
      .filter((task) => /实现|测试|审查|交付/u.test(task.title))
      .map((task) => task.id);
    const issue = this.host.createIssue(workspaceId, implement.id, {
      kind: "implementation_gap",
      severity: "medium",
      summary: "边界条件未覆盖",
      evidence: [],
      impactedTaskIds,
      blocking: true,
      suggestedAction: "create_fix_branch",
    });
    const branch = this.host.createDynamicBranch(workspaceId, implement.id, issue.id, {
      title: "边界条件修复支线",
      objective: "补充空输入、权限和异常路径处理",
      acceptanceCriteria: ["边界条件有测试", "审查无阻塞"],
      outputContract: { artifacts: [{ type: "code", name: "edge_case_fix", required: true }] },
      riskLevel: "medium",
    });
    this.host.progressSession(workspaceId, session, `Main Agent 动态创建子任务 ${branch.task.id}`);
    this.host.settleSession(workspaceId, session, "completed");
    this.host.setTaskStatus(implement.id, "waiting", "conflict", 45);
  }

  private executeAnalysisRemainingTask(workspaceId: Id, task: TaskNode): void {
    if (task.title.includes("质量")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "data_quality_report",
        uri: `memory://${workspaceId}/quality/data_quality_final.json`,
        version: "2",
        hash: "",
        schema: { missingChannelRatio: 0.02, caveat: true },
        summary: "质量检查完成，缺失渠道已单独归桶",
        sensitivity: "internal",
        sizeBytes: 256,
      }));
      return;
    }
    if (task.title.includes("趋势")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "trend_report",
        uri: `memory://${workspaceId}/reports/trend.md`,
        version: "1",
        hash: "",
        schema: { orderDropRatio: -0.18, amountDropRatio: -0.12 },
        summary: "订单量下降 18%，客单价下降 12%",
        sensitivity: "internal",
        sizeBytes: 512,
      }));
      return;
    }
    if (task.title.includes("渠道")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "channel_report",
        uri: `memory://${workspaceId}/reports/channel.md`,
        version: "1",
        hash: "",
        schema: { topContributor: "paid_search", contributionRatio: 0.46 },
        summary: "付费搜索渠道贡献了 46% 的下滑",
        sensitivity: "internal",
        sizeBytes: 512,
      }));
      return;
    }
    this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
      type: "report",
      name: "final_analysis",
      uri: `memory://${workspaceId}/reports/final_analysis.md`,
      version: "1",
      hash: "",
      schema: { conclusion: "channel_mix_shift", caveat: "2% historical channel missing" },
      summary: "下滑主要来自渠道结构变化，历史渠道缺失不影响整体趋势判断",
      sensitivity: "internal",
      sizeBytes: 768,
    }));
  }

  private executeGenericRemainingTask(workspaceId: Id, task: TaskNode): void {
    if (task.title.includes("测试")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "test_results",
        name: "test_results",
        uri: `memory://${workspaceId}/tests/results.json`,
        version: "1",
        hash: "",
        schema: { passed: 24, failed: 0 },
        summary: "24 项测试全部通过",
        sensitivity: "internal",
        sizeBytes: 256,
      }));
      return;
    }
    if (task.title.includes("审查")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "review_report",
        uri: `memory://${workspaceId}/reports/review.md`,
        version: "1",
        hash: "",
        schema: { blockingIssues: 0, suggestions: 2 },
        summary: "审查无阻塞问题，2 项非阻塞建议已记录",
        sensitivity: "internal",
        sizeBytes: 384,
      }));
      return;
    }
    if (task.title.includes("交付")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "delivery_report",
        uri: `memory://${workspaceId}/reports/delivery.md`,
        version: "1",
        hash: "",
        schema: { status: "completed" },
        summary: "代码、测试和审查结果已汇总",
        sensitivity: "internal",
        sizeBytes: 512,
      }));
      return;
    }
    this.executeRemainingTask(workspaceId, task);
  }

  private startDwdAndWaitForHuman(workspaceId: Id, dwd: TaskNode): void {
    this.host.setTaskStatus(dwd.id, "ready", "dependencies_satisfied", 0);
    this.host.setTaskStatus(dwd.id, "running", "dispatch_admitted", 10);
    const session = this.host.startSession(workspaceId, dwd.id, "开始构建 DWD 并检查主键");
    this.host.progressSession(workspaceId, session, "发现 ODS 订单表存在重复主键");
    this.produceArtifact(workspaceId, dwd, {
      type: "code",
      name: "dwd_order.sql",
      uri: `memory://${workspaceId}/sql/dwd_order.sql`,
      version: "1",
      hash: "",
      schema: { primaryKey: ["order_id"] },
      summary: "DWD 初版模型，质量检查未通过",
      sensitivity: "internal",
      sizeBytes: 768,
    });
    const evidence = this.produceArtifact(workspaceId, dwd, {
      type: "quality_report",
      name: "duplicate_key_findings",
      uri: `memory://${workspaceId}/quality/duplicate_keys.json`,
      version: "1",
      hash: "",
      schema: { duplicateKeys: 3 },
      summary: "发现 3 个重复订单主键",
      sensitivity: "internal",
      sizeBytes: 128,
    });
    const current = this.host.getView(workspaceId);
    const impactedTaskIds = current.tasks
      .filter((task) => task.title.includes("DWD") || task.title.includes("质量") || task.title.includes("汇总"))
      .map((task) => task.id);
    const issue = this.host.createIssue(workspaceId, dwd.id, {
      kind: "data_quality",
      severity: "high",
      summary: "订单主键重复",
      evidence: [evidence.id],
      impactedTaskIds,
      blocking: true,
      suggestedAction: "create_fix_branch",
    });
    const branch = this.host.createDynamicBranch(workspaceId, dwd.id, issue.id);
    this.host.progressSession(workspaceId, session, `Main Agent 动态创建子任务 ${branch.task.id}`);
    this.host.requestHumanInput(workspaceId, dwd.id, issue.id, impactedTaskIds);
    this.host.settleSession(workspaceId, session, "completed");
  }

  private executeRemainingTask(workspaceId: Id, task: TaskNode): void {
    if (task.title.includes("质量")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "quality_report",
        uri: `memory://${workspaceId}/quality/report.json`,
        version: "1",
        hash: "",
        schema: { primaryKeyUnique: true, amountValid: true, rowCount: 997 },
        summary: "DWD 质量验证通过：主键唯一、金额有效",
        sensitivity: "internal",
        sizeBytes: 256,
      }));
      return;
    }
    if (task.title.includes("汇总")) {
      this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
        type: "report",
        name: "delivery_summary",
        uri: `memory://${workspaceId}/reports/delivery.md`,
        version: "1",
        hash: "",
        schema: { status: "completed" },
        summary: "Schema、ODS、DWD、清洗支线和质量报告均已交付",
        sensitivity: "internal",
        sizeBytes: 512,
      }));
      return;
    }
    this.executeTask(workspaceId, task, (candidate) => this.produceArtifact(workspaceId, candidate, {
      type: "code",
      name: `${candidate.title}.sql`,
      uri: `memory://${workspaceId}/sql/${candidate.id}.sql`,
      version: "1",
      hash: "",
      schema: {},
      summary: candidate.objective,
      sensitivity: "internal",
      sizeBytes: 256,
    }));
  }

  private executeTask(
    workspaceId: Id,
    task: TaskNode,
    produce: (task: TaskNode) => Artifact,
  ): void {
    const current = this.host.getView(workspaceId).tasks.find((candidate) => candidate.id === task.id);
    if (!current || current.status === "done") return;
    if (current.status === "planned" || current.status === "waiting") {
      this.host.setTaskStatus(task.id, "ready", "dependencies_satisfied", current.progress);
    }
    this.host.setTaskStatus(task.id, "running", "dispatch_admitted", Math.max(10, current.progress));
    const session = this.host.startSession(workspaceId, task.id, `开始执行：${task.title}`);
    this.host.progressSession(workspaceId, session, `执行任务目标：${task.objective}`);
    produce(current);
    this.host.setTaskStatus(task.id, "review", "result_produced", 90);
    this.host.settleSession(workspaceId, session, "completed");
    this.host.setTaskStatus(task.id, "done", "acceptance_verified", 100);
  }

  private produceArtifact(
    workspaceId: Id,
    task: TaskNode,
    input: Omit<Artifact, "id" | "workspaceId" | "producerTaskId" | "createdAt">,
  ): Artifact {
    return this.host.createArtifact(workspaceId, task.id, input);
  }

  private requireTask(tasks: TaskNode[], title: string): TaskNode {
    const task = tasks.find((candidate) => candidate.title.toLowerCase().includes(title.toLowerCase()));
    if (!task) throw new Error(`Missing simulated task ${title}`);
    return task;
  }
}
