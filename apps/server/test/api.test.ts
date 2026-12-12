import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { HarnessAdapter, HarnessEvent, HarnessInput, HarnessSessionHandle } from "@step-workspace/harness";
import { createApp } from "../src/app.ts";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function createGoal(): Promise<string> {
  app = await createApp();
  await app.ready();
  const created = await app.inject({
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "订单数仓", rootPath: "/tmp/order-warehouse" },
  });
  expect(created.statusCode).toBe(201);
  const { workspace } = created.json();
  const goal = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspace.workspace.id}/goal`,
    payload: { objective: "构建订单数仓", acceptance: ["质量通过"] },
  });
  expect(goal.statusCode).toBe(200);
  return workspace.workspace.id;
}

describe("REST API", () => {
  it("exposes the workspace lifecycle endpoints", async () => {
    const id = await createGoal();
    const list = await app!.inject({ method: "GET", url: "/api/workspaces" });
    expect(list.statusCode).toBe(200);
    expect(list.json().workspaces).toHaveLength(1);

    const run = await app!.inject({ method: "POST", url: `/api/workspaces/${id}/run` });
    expect(run.statusCode).toBe(200);
    expect(run.json().taskIds).toHaveLength(5);

    const waiting = await app!.inject({ method: "GET", url: `/api/workspaces/${id}` });
    expect(waiting.json().workspace.workspace.status).toBe("waiting_for_human");
    const requestId = waiting.json().workspace.humanInputs[0].id;

    const events = await app!.inject({ method: "GET", url: `/api/workspaces/${id}/events?after=2` });
    expect(events.statusCode).toBe(200);
    expect(events.json().events.every((event: { sequence: number }) => event.sequence > 2)).toBe(true);

    const paused = await app!.inject({ method: "POST", url: `/api/workspaces/${id}/pause` });
    expect(paused.json().workspace.workspace.status).toBe("paused");
    const resumed = await app!.inject({ method: "POST", url: `/api/workspaces/${id}/resume` });
    expect(resumed.json().workspace.workspace.status).toBe("waiting_for_human");

    const answered = await app!.inject({
      method: "POST",
      url: `/api/workspaces/${id}/human-inputs/${requestId}/answer`,
      payload: { optionId: "latest" },
    });
    expect(answered.statusCode).toBe(200);
    expect(answered.json().workspace.workspace.status).toBe("completed");
    expect(answered.json().workspace.plan.version).toBe(2);

    const reset = await app!.inject({ method: "POST", url: `/api/workspaces/${id}/reset` });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().workspace.workspace.status).toBe("draft");
    expect(reset.json().workspace.tasks).toHaveLength(0);
  });

  it("returns structured validation and not-found errors", async () => {
    app = await createApp();
    await app.ready();
    const invalid = await app.inject({ method: "POST", url: "/api/workspaces", payload: { name: "" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("invalid_input");

    const relativeRoot = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      payload: { name: "Relative", rootPath: "test" },
    });
    expect(relativeRoot.statusCode).toBe(400);
    expect(relativeRoot.json().message).toContain("absolute path");

    const missing = await app.inject({ method: "GET", url: "/api/workspaces/ws_missing" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe("not_found");

    const badCursor = await app.inject({ method: "GET", url: "/api/workspaces/ws_missing/events?after=nope" });
    expect(badCursor.statusCode).toBe(400);
  });
});

describe("WebSocket", () => {
  it("broadcasts immutable workspace events", async () => {
    app = await createApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
    });
    const message = new Promise<string>((resolve) => {
      ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
    });
    await opened;
    const created = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      payload: { name: "WS workspace", rootPath: "/tmp/ws" },
    });
    expect(created.statusCode).toBe(201);
    const event = JSON.parse(await message);
    expect(event.type).toBe("workspace.created");
    expect(event.schemaVersion).toBe(1);
    expect(event.workspaceId).toBe(created.json().workspace.workspace.id);
    ws.close();
  });
});

describe("Tool approval API", () => {
  it("routes an explicit denial back to the harness and persists the answer", async () => {
    const adapter = new ApprovalAdapter();
    const rootPath = mkdtempSync(join(tmpdir(), "step-approval-api-"));
    app = await createApp({ harnesses: [adapter] });
    await app.ready();
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Approval API", rootPath },
      });
      const workspaceId = created.json().workspace.workspace.id;
      const node = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Run risky command" },
      });
      expect(node.statusCode).toBe(201);

      await vi.waitFor(async () => {
        const view = await app!.inject({ method: "GET", url: `/api/workspaces/${workspaceId}` });
        expect(view.json().workspace.humanInputs).toHaveLength(1);
      });
      const before = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}` });
      const request = before.json().workspace.humanInputs[0];
      expect(request.kind).toBe("tool_approval");

      const wrongEndpoint = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/human-inputs/${request.id}/answer`,
        payload: { confirmed: false },
      });
      expect(wrongEndpoint.statusCode).toBe(409);
      expect(wrongEndpoint.json().message).toContain("approvals endpoint");
      expect(adapter.session.responses).not.toContainEqual({ type: "approval_response", requestId: "ui-1", confirmed: false });

      const answered = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/approvals/${request.id}/answer`,
        payload: { confirmed: false },
      });
      expect(answered.statusCode).toBe(200);
      expect(answered.json().workspace.humanInputs[0].status).toBe("answered");
      expect(adapter.session.responses).toContainEqual({ type: "approval_response", requestId: "ui-1", confirmed: false });

      const repeated = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/approvals/${request.id}/answer`,
        payload: { confirmed: true },
      });
      expect(repeated.statusCode).toBe(409);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});

describe("Harness selection API", () => {
  it("lists configured harnesses and creates a node with the selected engine", async () => {
    const opencode = new OpenCodeInstantAdapter();
    const rootPath = mkdtempSync(join(tmpdir(), "step-harness-api-"));
    app = await createApp({ harnesses: [new InstantAdapter(), opencode] });
    await app.ready();
    try {
      const harnesses = await app.inject({ method: "GET", url: "/api/harnesses" });
      expect(harnesses.statusCode).toBe(200);
      expect(harnesses.json().harnesses.map((item: { id: string }) => item.id)).toEqual(["stepcode", "opencode"]);

      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Harness selection", rootPath },
      });
      const workspaceId = created.json().workspace.workspace.id;
      const node = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Run with OpenCode", harness: "opencode" },
      });
      expect(node.statusCode).toBe(201);
      expect(node.json().node.harness).toBe("opencode");
      expect(opencode.startOptions).toHaveLength(1);

      const invalid = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Invalid engine", harness: "unknown" },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("rejects an engine that is not configured on the host", async () => {
    const rootPath = mkdtempSync(join(tmpdir(), "step-harness-unavailable-api-"));
    app = await createApp({ harnesses: [new InstantAdapter()] });
    await app.ready();
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Unavailable harness", rootPath },
      });
      const workspaceId = created.json().workspace.workspace.id;
      const response = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Run with OpenCode", harness: "opencode" },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain("not configured");
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});

describe("Model selection API", () => {
  it("lists models from the engine CLI", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "step-models-api-"));
    const previous = process.env.STEPCODE_BINARY;
    try {
      const executable = join(fixture, "step");
      writeFileSync(executable, "#!/bin/sh\nprintf 'provider  model  context  max-out  thinking  images\\nstep  step-3.7-flash  262.1K  64K  no  no\\n'\n");
      chmodSync(executable, 0o755);
      process.env.STEPCODE_BINARY = executable;
      app = await createApp({ harnesses: [new InstantAdapter()] });
      await app.ready();
      const response = await app.inject({ method: "GET", url: "/api/models" });
      expect(response.statusCode).toBe(200);
      expect(response.json().models).toEqual([
        { provider: "step", id: "step-3.7-flash", contextWindow: 268390, maxTokens: 65536, thinking: false, images: false },
      ]);
    } finally {
      if (previous === undefined) delete process.env.STEPCODE_BINARY;
      else process.env.STEPCODE_BINARY = previous;
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("rejects model ids the engine does not advertise", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "step-models-api-"));
    const previous = process.env.STEPCODE_BINARY;
    const rootPath = mkdtempSync(join(tmpdir(), "step-models-api-"));
    try {
      const executable = join(fixture, "step");
      writeFileSync(executable, "#!/bin/sh\nprintf 'provider  model  context  max-out  thinking  images\\nstep  step-3.7-flash  262.1K  64K  no  no\\n'\n");
      chmodSync(executable, 0o755);
      process.env.STEPCODE_BINARY = executable;
      app = await createApp({ harnesses: [new InstantAdapter()] });
      await app.ready();
      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Validated", rootPath },
      });
      const workspaceId = created.json().workspace.workspace.id;
      const rejected = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Typo model", model: { provider: "step", modelId: "step-9" } },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().message).toContain("Unknown model");

      const accepted = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Known model", model: { provider: "step", modelId: "step-3.7-flash" } },
      });
      expect(accepted.statusCode).toBe(201);

      const foreignProvider = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Other harness", model: { provider: "anthropic", modelId: "claude-sonnet-5" } },
      });
      expect(foreignProvider.statusCode).toBe(201);
    } finally {
      if (previous === undefined) delete process.env.STEPCODE_BINARY;
      else process.env.STEPCODE_BINARY = previous;
      rmSync(fixture, { recursive: true, force: true });
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("stores the model chosen for a new node and switches it on a live session", async () => {
    const adapter = new InstantAdapter();
    const rootPath = mkdtempSync(join(tmpdir(), "step-models-api-"));
    app = await createApp({ harnesses: [adapter] });
    await app.ready();
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Models", rootPath },
      });
      const workspaceId = created.json().workspace.workspace.id;
      const nodeResponse = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Root task", model: { provider: "step", modelId: "step-3.5-flash" } },
      });
      expect(nodeResponse.statusCode).toBe(201);
      expect(nodeResponse.json().node.modelId).toBe("step-3.5-flash");

      const nodeId = nodeResponse.json().node.id;
      await vi.waitFor(async () => {
        const view = await app!.inject({ method: "GET", url: `/api/workspaces/${workspaceId}` });
        const node = view.json().workspace.canvasNodes.find((candidate: { id: string }) => candidate.id === nodeId);
        expect(node?.status).toBe("completed");
      });

      const switched = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes/${nodeId}/model`,
        payload: { provider: "step", modelId: "step-5" },
      });
      expect(switched.statusCode).toBe(200);
      expect(switched.json().node.modelId).toBe("step-5");
      expect(adapter.setModels).toEqual([{ type: "set_model", provider: "step", modelId: "step-5" }]);

      const events = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/events` });
      expect(events.json().events.map((event: { type: string }) => event.type)).toContain("canvas.node_model_changed");

      const invalid = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes/${nodeId}/model`,
        payload: { provider: "step" },
      });
      expect(invalid.statusCode).toBe(400);

      const cleared = await app.inject({
        method: "DELETE",
        url: `/api/workspaces/${workspaceId}/nodes/${nodeId}/model`,
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().node.modelId ?? null).toBeNull();
      const afterClear = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}` });
      const persisted = afterClear.json().workspace.canvasNodes.find((candidate: { id: string }) => candidate.id === nodeId);
      expect(persisted.modelId ?? null).toBeNull();
      expect(persisted.modelProvider ?? null).toBeNull();
    } finally {
      rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("rejects a model switch while the node is running", async () => {
    const previous = process.env.WORKSPACE_RUN_TIMEOUT_MS;
    process.env.WORKSPACE_RUN_TIMEOUT_MS = "5000";
    const rootPath = mkdtempSync(join(tmpdir(), "step-busy-"));
    try {
      app = await createApp({ harnesses: [new SilentAdapter()] });
      await app.ready();
      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Busy", rootPath },
      });
      const workspaceId = created.json().workspace.workspace.id;
      const node = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes`,
        payload: { prompt: "Slow task" },
      });
      const response = await app.inject({
        method: "POST",
        url: `/api/workspaces/${workspaceId}/nodes/${node.json().node.id}/model`,
        payload: { provider: "step", modelId: "step-5" },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("version_conflict");
    } finally {
      if (previous === undefined) delete process.env.WORKSPACE_RUN_TIMEOUT_MS;
      else process.env.WORKSPACE_RUN_TIMEOUT_MS = previous;
      rmSync(rootPath, { recursive: true, force: true });
    }
  });
});

class OpenCodeInstantAdapter implements HarnessAdapter {
  readonly id = "opencode" as const;
  readonly name = "opencode-instant";
  readonly startOptions: Array<{ resumeSessionId?: string }> = [];

  async startSession(options: { resumeSessionId?: string }): Promise<HarnessSessionHandle> {
    this.startOptions.push(options);
    return new InstantSession([]);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "opencode-instant-1" };
  }
}

class InstantAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "instant";
  readonly setModels: HarnessInput[] = [];

  async startSession(): Promise<HarnessSessionHandle> {
    return new InstantSession(this.setModels);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "instant-1" };
  }
}

class InstantSession implements HarnessSessionHandle {
  readonly id = "instant-1";
  private readonly listeners = new Set<(event: HarnessEvent) => void>();

  constructor(private readonly setModels: HarnessInput[]) {}

  send(input: HarnessInput): Promise<void> {
    if (input.type === "set_model") {
      this.setModels.push(input);
      return Promise.resolve();
    }
    if (input.type !== "prompt") return Promise.resolve();
    for (const listener of this.listeners) listener({ type: "assistant_message", text: "done" });
    for (const listener of this.listeners) listener({ type: "settled" });
    return Promise.resolve();
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

class ApprovalSession implements HarnessSessionHandle {
  readonly id = "approval-1";
  readonly responses: HarnessInput[] = [];
  private readonly listeners = new Set<(event: HarnessEvent) => void>();

  send(input: HarnessInput): Promise<void> {
    this.responses.push(input);
    if (input.type === "prompt") {
      this.emit({
        type: "approval_requested",
        requestId: "ui-1",
        method: "confirm",
        title: "允许执行高风险命令？",
        message: "git reset --hard origin/main",
        details: { command: "git reset --hard origin/main" },
      });
    }
    if (input.type === "approval_response") {
      this.emit({ type: "assistant_message", text: JSON.stringify({ summary: "handled", childSessions: [] }) });
      this.emit({ type: "settled" });
    }
    return Promise.resolve();
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class ApprovalAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "approval";
  readonly session = new ApprovalSession();

  async startSession(): Promise<HarnessSessionHandle> {
    return this.session;
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "approval-1" };
  }
}

class SilentAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "silent";

  async startSession(): Promise<HarnessSessionHandle> {
    return {
      id: "silent-1",
      send: () => Promise.resolve(),
      subscribe: () => () => undefined,
      close: () => Promise.resolve(),
    };
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "silent-1" };
  }
}
