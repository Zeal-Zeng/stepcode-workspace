import { useState } from "react";
import type { CanvasMessage, CanvasToolStatus } from "@step-workspace/contracts";
import { formatTime } from "../../shared/labels";

const OUTPUT_PREVIEW_LENGTH = 4000;

const toolStatusLabels: Record<CanvasToolStatus, string> = {
  pending: "等待中",
  running: "运行中",
  completed: "已完成",
  error: "失败",
};

function inputText(input: unknown): string {
  if (typeof input === "string") return input;
  return JSON.stringify(input, null, 2) ?? String(input);
}

function commandPreview(message: CanvasMessage): string {
  if (typeof message.toolInput !== "object" || message.toolInput === null) return "";
  if (!("command" in message.toolInput) || typeof message.toolInput.command !== "string") return "";
  return message.toolInput.command.replace(/\s+/g, " ").trim().slice(0, 120);
}

export function ToolMessage({ message }: { message: CanvasMessage }) {
  const [showAllOutput, setShowAllOutput] = useState(false);
  const output = message.toolOutput ?? "";
  const expandedOutput = showAllOutput ? output : output.slice(0, OUTPUT_PREVIEW_LENGTH);
  const command = commandPreview(message);
  const status = message.toolStatus;
  const exitCode = message.toolExitCode;

  return (
    <li className="tool-call">
      <details open={status === "error" || undefined}>
        <summary>
          <span className="tool-call-name">{message.toolName ?? "tool"}</span>
          {status && <span className={`tool-call-status status-${status}`}>{toolStatusLabels[status]}</span>}
          {exitCode !== undefined && <span className="tool-exit-code">退出码 {exitCode}</span>}
          <time>{formatTime(message.timestamp)}</time>
        </summary>
        {command && <code className="tool-command-preview" title={command}>{command}</code>}
        <div className="tool-call-body">
          {message.toolInput !== undefined && (
            <section className="tool-detail">
              <h4>输入</h4>
              <pre>{inputText(message.toolInput)}</pre>
            </section>
          )}
          {message.toolError && (
            <section className="tool-detail tool-detail-error" role="alert">
              <h4>错误</h4>
              <pre>{message.toolError}</pre>
            </section>
          )}
          {message.toolOutput !== undefined && (
            <section className="tool-detail">
              <div className="tool-detail-heading">
                <h4>输出</h4>
                {output.length > OUTPUT_PREVIEW_LENGTH && (
                  <button type="button" onClick={() => setShowAllOutput((value) => !value)}>
                    {showAllOutput ? "收起" : `显示完整输出（${output.length.toLocaleString()} 字符）`}
                  </button>
                )}
              </div>
              <pre>{expandedOutput || "（无输出）"}</pre>
            </section>
          )}
        </div>
      </details>
    </li>
  );
}
