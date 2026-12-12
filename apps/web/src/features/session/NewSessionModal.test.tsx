import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CanvasNode } from "@step-workspace/contracts";
import { NewSessionModal } from "./NewSessionModal";

const parent: CanvasNode = {
  id: "node_parent",
  workspaceId: "ws_1",
  parentNodeId: null,
  title: "OpenCode parent",
  titleSource: "prompt",
  prompt: "Parent task",
  status: "completed",
  harness: "opencode",
  harnessSessionId: "ses_parent",
  summary: "Done",
  handoffSummary: "",
  messages: [],
  error: null,
  origin: null,
  createdAt: "2026-12-12T10:00:00.000Z",
  updatedAt: "2026-12-12T10:00:00.000Z",
};

describe("NewSessionModal", () => {
  it("offers both execution engines for a new root session", () => {
    const html = renderToStaticMarkup(<NewSessionModal
      parent={null}
      pending={false}
      loadModels={async () => []}
      harnesses={[{ id: "stepcode", name: "StepCode" }, { id: "opencode", name: "OpenCode" }]}
      onCreate={vi.fn()}
      onClose={vi.fn()}
    />);
    expect(html).toContain("执行引擎");
    expect(html).toContain("StepCode");
    expect(html).toContain("OpenCode");
  });

  it("defaults a child session to its parent engine", () => {
    const html = renderToStaticMarkup(<NewSessionModal
      parent={parent}
      pending={false}
      loadModels={async () => []}
      harnesses={[{ id: "stepcode", name: "StepCode" }, { id: "opencode", name: "OpenCode" }]}
      onCreate={vi.fn()}
      onClose={vi.fn()}
    />);
    expect(html).toMatch(/<option value="opencode" selected="">OpenCode<\/option>/);
  });
});
