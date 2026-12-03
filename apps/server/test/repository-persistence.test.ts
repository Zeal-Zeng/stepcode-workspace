import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryWorkspaceRepository } from "../src/repository.ts";

describe("Workspace repository persistence", () => {
  it("restores workspaces and canvas nodes after a restart", () => {
    const root = mkdtempSync(join(tmpdir(), "step-workspace-store-"));
    const file = join(root, "workspaces.json");
    try {
      const first = new InMemoryWorkspaceRepository(file);
      const workspace = first.createWorkspace({ name: "Persisted", rootPath: "/tmp/project" });
      first.appendEvent(workspace.workspace.id, "canvas.node_created", {
        node: {
          id: "node_1",
          workspaceId: workspace.workspace.id,
          parentNodeId: null,
          title: "Session",
          prompt: "Hello",
          status: "completed",
          stepSessionId: "rpc-1",
          summary: "Done",
          handoffSummary: "",
          messages: [],
          error: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      });

      const second = new InMemoryWorkspaceRepository(file);
      const restored = second.getView(workspace.workspace.id);
      expect(restored.workspace.name).toBe("Persisted");
      expect(restored.canvasNodes).toHaveLength(1);
      expect(restored.canvasNodes[0]?.summary).toBe("Done");
      expect(second.getEvents(workspace.workspace.id)).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns a not-found error for an unknown workspace", () => {
    const repository = new InMemoryWorkspaceRepository();
    expect(() => repository.getView("ws_missing")).toThrow(/Unknown workspace/);
  });
});
