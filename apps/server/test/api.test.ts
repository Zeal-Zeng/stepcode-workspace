import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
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
