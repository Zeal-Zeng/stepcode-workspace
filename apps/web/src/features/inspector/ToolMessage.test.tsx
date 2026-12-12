import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CanvasMessage } from "@step-workspace/contracts";
import { ToolMessage } from "./ToolMessage";

describe("ToolMessage", () => {
  it("renders command input, output, exit code and errors", () => {
    const message: CanvasMessage = {
      id: "tool_1",
      role: "tool",
      toolName: "run_command",
      toolStatus: "error",
      toolInput: { command: "deploy --batch B1" },
      toolOutput: "deploy failed",
      toolError: "permission denied",
      toolExitCode: 2,
      content: "run_command 执行失败 · 退出码 2",
      timestamp: "2026-12-12T09:19:28.183Z",
    };

    const html = renderToStaticMarkup(<ToolMessage message={message} />);
    expect(html).toContain("run_command");
    expect(html).toContain("deploy --batch B1");
    expect(html).toContain("deploy failed");
    expect(html).toContain("permission denied");
    expect(html).toContain("退出码 2");
    expect(html).toContain("open=\"\"");
  });

  it("limits large output until the reader expands it", () => {
    const output = `${"a".repeat(4000)}TAIL`;
    const message: CanvasMessage = {
      id: "tool_2",
      role: "tool",
      toolName: "shell",
      toolStatus: "completed",
      toolOutput: output,
      content: "shell 已完成",
      timestamp: "2026-12-12T09:19:28.183Z",
    };

    const html = renderToStaticMarkup(<ToolMessage message={message} />);
    expect(html).not.toContain("TAIL");
    expect(html).toContain("显示完整输出");
    expect(html).toContain("4,004");
  });
});
