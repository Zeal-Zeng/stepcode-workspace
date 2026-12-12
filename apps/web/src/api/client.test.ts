import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("posts child session input to the nodes endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ node: { id: "node_2" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.createNode("ws_1", { prompt: "Check edges", parentNodeId: "node_1", harness: "opencode" })).resolves.toEqual({ node: { id: "node_2" } });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/ws_1/nodes", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ prompt: "Check edges", parentNodeId: "node_1", harness: "opencode" }),
    }));
  });

  it("lists the harnesses available on the host", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      harnesses: [{ id: "stepcode", name: "stepcode" }, { id: "opencode", name: "opencode-server" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.listHarnesses()).resolves.toEqual({
      harnesses: [{ id: "stepcode", name: "stepcode" }, { id: "opencode", name: "opencode-server" }],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/harnesses");
  });

  it("patches a node title", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ node: { id: "node_1", title: "New title" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.renameNode("ws_1", "node_1", "New title")).resolves.toEqual({ node: { id: "node_1", title: "New title" } });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/ws_1/nodes/node_1/title", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ title: "New title" }),
    }));
  });

  it("surfaces the protocol error code", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: "not_found", message: "Missing workspace" }), { status: 404 })));
    await expect(api.getWorkspace("missing")).rejects.toMatchObject({ name: "ApiRequestError", code: "not_found", message: "Missing workspace" });
  });

  it("posts approval answers to the dedicated endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ workspace: { workspace: { id: "ws_1" } } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.answerApproval("ws_1", "hir_1", { confirmed: true })).resolves.toEqual({ workspace: { workspace: { id: "ws_1" } } });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/ws_1/approvals/hir_1/answer", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ confirmed: true }),
    }));
  });

  it("uses after sequence for event history", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ events: [], lastSequence: 8 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.getEvents("ws_1", 7)).resolves.toEqual({ events: [], lastSequence: 8 });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/workspaces/ws_1/events?after=7");
  });
});
