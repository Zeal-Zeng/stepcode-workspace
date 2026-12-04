import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
          harness: "stepcode",
          harnessSessionId: "rpc-1",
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
      expect(restored.canvasNodes[0]?.harness).toBe("stepcode");
      expect(restored.canvasNodes[0]?.harnessSessionId).toBe("rpc-1");
      expect(second.getEvents(workspace.workspace.id)).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("migrates canvas nodes written before the harness split", () => {
    const root = mkdtempSync(join(tmpdir(), "step-workspace-legacy-"));
    const file = join(root, "workspaces.json");
    try {
      const first = new InMemoryWorkspaceRepository(file);
      const workspace = first.createWorkspace({ name: "Legacy", rootPath: "/tmp/project" });
      const legacyNode = (id: string, extra: Record<string, unknown>) => ({
        id,
        workspaceId: workspace.workspace.id,
        parentNodeId: null,
        title: "Legacy run",
        titleSource: "prompt",
        prompt: "Hello",
        status: "completed",
        summary: "Done",
        handoffSummary: "",
        messages: [],
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...extra,
      });
      writeFileSync(file, JSON.stringify({
        version: 1,
        workspaces: [{
          view: {
            ...first.getView(workspace.workspace.id),
            canvasNodes: [
              legacyNode("node_stepcode", { stepSessionId: "rpc-1" }),
              legacyNode("node_opencode", {
                stepSessionId: null,
                origin: { provider: "opencode", sessionId: "oc-1", title: "Imported", updatedAt: new Date().toISOString() },
              }),
            ],
          },
          events: [],
        }],
      }));

      const restored = new InMemoryWorkspaceRepository(file).getView(workspace.workspace.id).canvasNodes;
      expect(restored).toHaveLength(2);
      expect(restored[0]?.harness).toBe("stepcode");
      expect(restored[0]?.harnessSessionId).toBe("rpc-1");
      expect(restored[0]).not.toHaveProperty("stepSessionId");
      expect(restored[1]?.harness).toBe("opencode");
      expect(restored[1]?.harnessSessionId).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns a not-found error for an unknown workspace", () => {
    const repository = new InMemoryWorkspaceRepository();
    expect(() => repository.getView("ws_missing")).toThrow(/Unknown workspace/);
  });
});
