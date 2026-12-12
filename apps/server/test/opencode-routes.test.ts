import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { CanvasNode, WorkspaceEvent, WorkspaceView } from "@step-workspace/contracts";
import type { OpencodeWorkspaceRpc } from "@step-workspace/opencode-plugin/client";
import { createApp } from "../src/app.ts";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const now = new Date().toISOString();
const workspace = {
  id: "ws_test",
  name: "OpenCode Workspace",
  rootPath: process.cwd(),
  status: "draft" as const,
  autonomyLevel: "balanced" as const,
  policy: {
    maxConcurrency: 4,
    maxTasks: 100,
    maxTokens: 1_000_000,
    allowedRoots: [process.cwd()],
    requireApprovalForHighRisk: true,
    allowExternalNetwork: false,
  },
  currentPlanVersionId: null,
  createdAt: now,
  updatedAt: now,
};
const view: WorkspaceView = {
  workspace,
  goal: null,
  plan: null,
  tasks: [],
  dependencies: [],
  sessions: [],
  artifacts: [],
  contextPackets: [],
  decisions: [],
  issues: [],
  branches: [],
  humanInputs: [],
  canvasNodes: [],
  budget: { usedTokens: 0, limitTokens: 1_000_000, usedCostMicros: 0, runningSessions: 0, maxConcurrency: 4 },
  lastEventSequence: 1,
};
const node: CanvasNode = {
  id: "node_test",
  workspaceId: workspace.id,
  parentNodeId: null,
  title: "测试会话",
  titleSource: "prompt",
  prompt: "测试",
  status: "running",
  harness: "opencode",
  harnessSessionId: "ses_test",
  summary: "",
  handoffSummary: "",
  messages: [],
  error: null,
  origin: null,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};
const event: WorkspaceEvent = {
  id: "evt_test",
  type: "canvas.node_created",
  schemaVersion: 1,
  workspaceId: workspace.id,
  planVersionId: null,
  taskId: null,
  sessionId: node.harnessSessionId,
  runId: null,
  sequence: 1,
  timestamp: now,
  payload: { node },
};

function fakeRpc() {
  const methods = {
    listWorkspaces: vi.fn(async () => ({ workspaces: [workspace] })),
    createWorkspace: vi.fn(async () => view),
    getWorkspace: vi.fn(async () => view),
    getEvents: vi.fn(async () => ({ events: [event], lastSequence: 1 })),
    createNode: vi.fn(async () => node),
    sendNodeMessage: vi.fn(async () => node),
    stopNode: vi.fn(async () => node),
    setNodeArchived: vi.fn(async () => node),
    renameNode: vi.fn(async () => node),
    listExternalSessions: vi.fn(async () => ({ sessions: [] })),
    importExternalSessions: vi.fn(async () => ({ nodes: [node], skipped: 0 })),
  };
  const subscribe = vi.fn(() => ({
    [Symbol.asyncIterator]: async function* () {
      yield {
        type: "rpc.step-workspace.updated",
        location: { directory: process.cwd() },
        data: { event },
      };
    },
  }));
  return { methods, subscribe, rpc: { ...methods, events: { subscribe } } as unknown as OpencodeWorkspaceRpc };
}

describe("OpenCode workspace BFF", () => {
  it("maps the session-tree REST contract to plugin RPC methods", async () => {
    const fake = fakeRpc();
    app = await createApp({ opencodeWorkspace: fake.rpc });
    await app.ready();

    const list = await app.inject({ method: "GET", url: "/api/workspaces" });
    expect(list.statusCode).toBe(200);
    expect(fake.methods.listWorkspaces).toHaveBeenCalledWith({});

    const harnesses = await app.inject({ method: "GET", url: "/api/harnesses" });
    expect(harnesses.statusCode).toBe(200);
    expect(harnesses.json()).toEqual({ harnesses: [{ id: "opencode", name: "OpenCode" }] });

    const created = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      payload: { name: workspace.name, rootPath: workspace.rootPath, autonomyLevel: "balanced" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().workspace.workspace.id).toBe(workspace.id);
    expect(fake.methods.createWorkspace).toHaveBeenCalledWith({
      name: workspace.name,
      rootPath: workspace.rootPath,
      autonomyLevel: "balanced",
    });

    const createdNode = await app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/nodes`,
      payload: { prompt: "测试", parentNodeId: "node_parent", harness: "opencode" },
    });
    expect(createdNode.statusCode).toBe(201);
    expect(fake.methods.createNode).toHaveBeenCalledWith({ workspaceId: workspace.id, prompt: "测试", parentNodeId: "node_parent", harness: "opencode" });

    await app.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/nodes/${node.id}/messages`, payload: { message: "继续" } });
    expect(fake.methods.sendNodeMessage).toHaveBeenCalledWith({ workspaceId: workspace.id, nodeId: node.id, message: "继续" });

    await app.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/nodes/${node.id}/stop` });
    expect(fake.methods.stopNode).toHaveBeenCalledWith({ workspaceId: workspace.id, nodeId: node.id });

    await app.inject({ method: "POST", url: `/api/workspaces/${workspace.id}/nodes/${node.id}/archive`, payload: { archived: true } });
    expect(fake.methods.setNodeArchived).toHaveBeenCalledWith({ workspaceId: workspace.id, nodeId: node.id, archived: true });

    await app.inject({ method: "PATCH", url: `/api/workspaces/${workspace.id}/nodes/${node.id}/title`, payload: { title: "新标题" } });
    expect(fake.methods.renameNode).toHaveBeenCalledWith({ workspaceId: workspace.id, nodeId: node.id, title: "新标题" });

    await app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/external-sessions?provider=opencode` });
    expect(fake.methods.listExternalSessions).toHaveBeenCalledWith({ workspaceId: workspace.id, provider: "opencode" });

    const imported = await app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/import`,
      payload: { sessions: [{ provider: "opencode", id: "ses_test" }] },
    });
    expect(imported.statusCode).toBe(201);
    expect(fake.methods.importExternalSessions).toHaveBeenCalledWith({
      workspaceId: workspace.id,
      sessions: [{ provider: "opencode", id: "ses_test" }],
    });

    const history = await app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/events?after=0` });
    expect(history.statusCode).toBe(200);
    expect(history.json().events).toHaveLength(1);
    expect(fake.methods.getEvents).toHaveBeenCalledWith({ workspaceId: workspace.id, after: 0 });
  });

  it("validates BFF input and preserves declared RPC errors", async () => {
    const fake = fakeRpc();
    fake.methods.getWorkspace.mockRejectedValueOnce({ type: "not_found", message: "Unknown workspace ws_missing" });
    fake.methods.createNode.mockRejectedValueOnce({ type: "conflict", message: "Session is still running" });
    app = await createApp({ opencodeWorkspace: fake.rpc });
    await app.ready();

    const invalid = await app.inject({ method: "POST", url: "/api/workspaces", payload: { name: "", rootPath: "/tmp" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("invalid_input");
    expect(fake.methods.createWorkspace).not.toHaveBeenCalled();

    const unsupportedHarness = await app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/nodes`,
      payload: { prompt: "StepCode is unavailable in plugin mode", harness: "stepcode" },
    });
    expect(unsupportedHarness.statusCode).toBe(400);
    expect(fake.methods.createNode).not.toHaveBeenCalled();

    const badCursor = await app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/events?after=nope` });
    expect(badCursor.statusCode).toBe(400);
    const hugeCursor = await app.inject({ method: "GET", url: `/api/workspaces/${workspace.id}/events?after=999999999999999999999` });
    expect(hugeCursor.statusCode).toBe(400);

    const missing = await app.inject({ method: "GET", url: "/api/workspaces/ws_missing" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ code: "not_found", message: "Unknown workspace ws_missing" });

    const conflict = await app.inject({
      method: "POST",
      url: `/api/workspaces/${workspace.id}/nodes`,
      payload: { prompt: "继续" },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ code: "conflict", message: "Session is still running" });
  });

  it("streams plugin events over the browser WebSocket", async () => {
    const fake = fakeRpc();
    app = await createApp({ opencodeWorkspace: fake.rpc });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
    });
    const message = new Promise<string>((resolve) => {
      ws.addEventListener("message", (incoming) => resolve(String(incoming.data)), { once: true });
    });
    await opened;
    expect(JSON.parse(await message)).toEqual(event);
    expect(fake.subscribe).toHaveBeenCalledWith("updated");
    ws.close();
  });
});
