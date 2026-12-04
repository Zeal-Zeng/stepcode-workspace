import { describe, expect, it } from "vitest";
import type { CanvasNode, WorkspaceEvent, WorkspaceView } from "@step-workspace/contracts";
import { applyNode, describeEvent, emptyEventState, mergeEvents, nodeFromEvent } from "./events";

const event = (id: string, sequence: number, type = "canvas.node_progress", payload: Record<string, unknown> = {}): WorkspaceEvent => ({
  id, sequence, planVersionId: null, type, schemaVersion: 1,
  workspaceId: "ws_1", taskId: null, sessionId: null, runId: null,
  timestamp: "2026-12-01T12:00:00.000Z", payload,
} as WorkspaceEvent);

const node = (id: string, updatedAt: string, status: CanvasNode["status"] = "running"): CanvasNode => ({
  id, workspaceId: "ws_1", parentNodeId: null, title: id, prompt: "p", status,
  harness: "stepcode", harnessSessionId: null, summary: "", handoffSummary: "", messages: [], error: null,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt,
});

const view = (nodes: CanvasNode[]): WorkspaceView => ({ workspace: { id: "ws_1" }, canvasNodes: nodes } as WorkspaceView);

describe("mergeEvents", () => {
  it("sorts by sequence and deduplicates by id", () => {
    const first = mergeEvents(emptyEventState, [event("b", 2), event("a", 1)]);
    const next = mergeEvents(first, [event("a", 1), event("c", 3)]);
    expect(next.events.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(next.lastSequence).toBe(3);
  });

  it("rejects old live sequences but accepts backfill", () => {
    const live = mergeEvents(emptyEventState, [event("e", 5)]);
    expect(mergeEvents(live, [event("d", 4)]).events.map((item) => item.id)).toEqual(["e"]);
    expect(mergeEvents(live, [event("d", 4)], true).events.map((item) => item.sequence)).toEqual([4, 5]);
  });
});

describe("node snapshots", () => {
  it("extracts only well-formed canvas node payloads", () => {
    expect(nodeFromEvent(event("a", 1, "canvas.node_started", { node: node("n1", "t1") }))?.id).toBe("n1");
    expect(nodeFromEvent(event("a", 1, "canvas.node_started", { node: { id: "n1" } }))).toBeNull();
    expect(nodeFromEvent(event("a", 1, "workspace.updated", { node: node("n1", "t1") }))).toBeNull();
  });

  it("appends new nodes, replaces newer snapshots, ignores stale ones", () => {
    const base = view([node("n1", "2026-12-01T00:00:02.000Z")]);
    expect(applyNode(base, node("n2", "2026-12-01T00:00:01.000Z")).canvasNodes.map((item) => item.id)).toEqual(["n1", "n2"]);
    expect(applyNode(base, node("n1", "2026-12-01T00:00:03.000Z", "completed")).canvasNodes[0]?.status).toBe("completed");
    expect(applyNode(base, node("n1", "2026-12-01T00:00:01.000Z", "failed"))).toBe(base);
  });

  it("describes node events by title and status", () => {
    expect(describeEvent(event("a", 1, "canvas.node_completed", { node: node("Lint", "t", "completed") }))).toBe("「Lint」已完成");
  });
});
