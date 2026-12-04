import { describe, expect, it } from "vitest";
import type { CanvasNode } from "@step-workspace/contracts";
import { archivedIds, buildSessionGraph } from "./sessionCanvasModel";

let clock = 0;
function node(id: string, parentNodeId: string | null = null, status: CanvasNode["status"] = "completed"): CanvasNode {
  clock += 1;
  const at = new Date(Date.UTC(2026, 11, 1, 0, 0, clock)).toISOString();
  return {
    id, workspaceId: "ws_1", parentNodeId, title: id, prompt: "task", status,
    harness: "stepcode", harnessSessionId: null, summary: "", handoffSummary: "", messages: [], error: null,
    createdAt: at, updatedAt: at,
  };
}

const positionsOf = (nodes: CanvasNode[]) =>
  Object.fromEntries(buildSessionGraph(nodes, null, new Set()).flowNodes.map((item) => [item.id, item.position]));

describe("buildSessionGraph layout", () => {
  it("centers a parent on its children and puts children one column right", () => {
    const pos = positionsOf([node("root"), node("a", "root"), node("b", "root")]);
    expect(pos.a!.x).toBe(pos.b!.x);
    expect(pos.a!.x).toBeGreaterThan(pos.root!.x);
    expect(pos.root!.y).toBe((pos.a!.y + pos.b!.y) / 2);
  });

  it("keeps subtrees from overlapping and orders siblings by creation time", () => {
    const nodes = [node("root"), node("a", "root"), node("b", "root"), node("a1", "a"), node("a2", "a")];
    const pos = positionsOf([...nodes].reverse());
    expect(pos.a1!.y).toBeLessThan(pos.a2!.y);
    expect(pos.a2!.y).toBeLessThan(pos.b!.y);
    expect(pos.a!.y).toBeLessThan(pos.b!.y);
  });

  it("treats nodes with a missing parent as roots instead of dropping them", () => {
    const graph = buildSessionGraph([node("root"), node("orphan", "gone")], null, new Set());
    expect(graph.flowNodes.map((item) => item.id).sort()).toEqual(["orphan", "root"]);
    expect(graph.edges).toEqual([]);
  });

  it("animates edges into active children only", () => {
    const graph = buildSessionGraph([node("root"), node("run", "root", "running"), node("done", "root")], "run", new Set());
    expect(graph.edges.find((edge) => edge.target === "run")?.animated).toBe(true);
    expect(graph.edges.find((edge) => edge.target === "done")?.animated).toBe(false);
    expect(graph.flowNodes.find((item) => item.id === "run")?.selected).toBe(true);
    expect(graph.flowNodes.find((item) => item.id === "root")?.data.childCount).toBe(2);
  });
});

describe("archivedIds", () => {
  it("hides an archived node together with its whole subtree but not its parent or siblings", () => {
    const nodes = [
      node("root"),
      { ...node("a", "root"), archivedAt: "2026-12-01T00:00:00.000Z" },
      node("a1", "a"),
      node("a11", "a1"),
      node("b", "root"),
      { ...node("legacy", "root"), archivedAt: null },
    ];
    expect([...archivedIds(nodes)].sort()).toEqual(["a", "a1", "a11"]);
  });

  it("terminates on parent cycles", () => {
    expect([...archivedIds([node("x", "y"), node("y", "x")])]).toEqual([]);
  });
});
