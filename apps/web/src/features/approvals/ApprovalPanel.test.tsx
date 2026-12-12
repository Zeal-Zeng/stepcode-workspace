import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HumanInputRequest } from "@step-workspace/contracts";
import { ApprovalPanel } from "./ApprovalPanel";

const base: HumanInputRequest = {
  id: "hir_1",
  workspaceId: "ws_1",
  kind: "tool_approval",
  question: "允许执行高风险命令？",
  context: "git reset --hard origin/main",
  options: [],
  recommendation: null,
  impact: "阻塞当前会话",
  blockingScope: ["node_1"],
  defaultBehavior: "pause_affected",
  status: "pending",
  requestedBy: "stepcode",
  answeredBy: null,
  answer: null,
  decisionId: null,
  metadata: { nodeId: "node_1", harnessRequestId: "ui-1", method: "confirm" },
  createdAt: "2026-12-12T10:00:00.000Z",
  deadlineAt: "2026-12-12T10:05:00.000Z",
  answeredAt: null,
};

describe("ApprovalPanel", () => {
  it("renders the command details and explicit allow/deny actions", () => {
    const html = renderToStaticMarkup(<ApprovalPanel requests={[base]} pending={false} onAnswer={async () => true} />);
    expect(html).toContain("允许执行高风险命令？");
    expect(html).toContain("git reset --hard origin/main");
    expect(html).toContain("允许一次");
    expect(html).toContain("拒绝");
  });

  it("renders select options and text input dialogs", () => {
    const select = renderToStaticMarkup(<ApprovalPanel requests={[{
      ...base,
      options: [{ id: "A", title: "Option A", description: "", recommended: false }],
      metadata: { method: "select" },
    }]} pending={false} onAnswer={async () => true} />);
    expect(select).toContain("Option A");

    const input = renderToStaticMarkup(<ApprovalPanel requests={[{
      ...base,
      metadata: { method: "input" },
    }]} pending={false} onAnswer={async () => true} />);
    expect(input).toContain("审批输入");
    expect(input).toContain("提交");
  });
});
