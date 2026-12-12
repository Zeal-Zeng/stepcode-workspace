import { describe, expect, it } from "vitest";
import type { OpencodeCanvasNode } from "../rpc.ts";
import { sessionTreeRows } from "./session-tree.ts";

function node(id: string, parentNodeId: string | null, createdAt = "2026-12-12T00:00:00.000Z"): OpencodeCanvasNode {
  return {
    id,
    workspaceId: "ws_test",
    parentNodeId,
    title: id,
    titleSource: "prompt",
    prompt: id,
    status: "completed",
    harness: "opencode",
    harnessSessionId: `ses_${id}`,
    summary: "",
    handoffSummary: "",
    messages: [],
    error: null,
    origin: null,
    archivedAt: null,
    createdAt,
    updatedAt: createdAt,
  };
}

describe("sessionTreeRows", () => {
  it("orders roots and children by creation time", () => {
    const rows = sessionTreeRows([
      node("child_b", "root_a", "2026-12-12T00:00:02.000Z"),
      node("root_b", null, "2026-12-12T00:00:01.000Z"),
      node("child_a", "root_a", "2026-12-12T00:00:01.000Z"),
      node("root_a", null, "2026-12-12T00:00:00.000Z"),
    ]);
    expect(rows.map((row) => [row.node.id, row.depth])).toEqual([
      ["root_a", 0],
      ["child_a", 1],
      ["child_b", 1],
      ["root_b", 0],
    ]);
  });

  it("keeps orphaned and cyclic nodes visible without duplicating them", () => {
    const rows = sessionTreeRows([
      node("orphan", "missing"),
      node("cycle_a", "cycle_b"),
      node("cycle_b", "cycle_a"),
    ]);
    expect(rows.map((row) => row.node.id).sort()).toEqual(["cycle_a", "cycle_b", "orphan"]);
    expect(new Set(rows.map((row) => row.node.id)).size).toBe(rows.length);
  });
});
