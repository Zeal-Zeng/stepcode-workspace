import { describe, expect, it, vi } from "vitest";
import { createFauxStepCodeAdapter, FauxStepCodeAdapter } from "./faux.ts";

const startOptions = {
  workspaceId: "ws-1",
  taskId: "task-1",
  role: "main" as const,
  cwd: "/tmp/workspace",
};

describe("FauxStepCodeAdapter", () => {
  it("runs a scripted session lifecycle, replays events, and unsubscribes", async () => {
    let id = 0;
    const adapter = createFauxStepCodeAdapter({
      nextId: () => `faux-${++id}`,
      now: () => new Date("2026-11-30T00:00:00.000Z"),
    });
    const session = await adapter.startSession(startOptions);
    expect(session.id).toBe("faux-1");
    const listener = vi.fn();
    const unsubscribe = session.subscribe(listener);
    await session.send({ type: "prompt", message: "hello" });
    expect(listener.mock.calls.map(([event]) => event.type)).toEqual([
      "agent_start",
      "message_end",
      "agent_settled",
    ]);
    expect(listener.mock.calls[2]?.[0]).toMatchObject({ sessionId: "faux-1", timestamp: "2026-11-30T00:00:00.000Z" });
    unsubscribe();
    session.emit({ type: "custom", payload: { value: 1 } });
    expect(listener).toHaveBeenCalledTimes(3);
    await session.close();
  });

  it("supports custom scripts, injected events, failures, and idempotent close", async () => {
    const adapter = new FauxStepCodeAdapter({
      scripts: {
        prompt: [{ type: "event", event: { type: "custom_progress", payload: { step: 1 } } }],
        broken: [{ type: "failure", message: "scripted failure" }],
      },
    });
    const session = await adapter.startSession(startOptions);
    const events: string[] = [];
    session.subscribe((event) => events.push(event.type));
    await session.send({ type: "prompt", message: "hello" });
    session.emit({ type: "human_input_requested", payload: { requestId: "hir-1" } });
    expect(events).toEqual(["custom_progress", "human_input_requested"]);
    await expect(session.send({ type: "broken" })).rejects.toThrow("scripted failure");
    await expect(session.send({ type: "unknown" })).rejects.toThrow("No faux script");
    await Promise.all([session.close(), session.close()]);
    await expect(session.send({ type: "prompt" })).rejects.toThrow("closed");
    expect(() => session.subscribe(() => undefined)).toThrow("closed");
    expect(() => session.emit({ type: "custom", payload: {} })).toThrow("closed");
    expect(await adapter.healthCheck()).toMatchObject({ ok: true, version: "faux-1" });
  });

  it("cancels delayed script work on close", async () => {
    vi.useFakeTimers();
    try {
      const adapter = new FauxStepCodeAdapter({
        scripts: { prompt: [{ type: "event", delayMs: 100, event: { type: "agent_settled", payload: {} } }] },
      });
      const session = await adapter.startSession(startOptions);
      const listener = vi.fn();
      session.subscribe(listener);
      const sending = session.send({ type: "prompt" });
      await session.close();
      await vi.advanceTimersByTimeAsync(200);
      await sending;
      expect(listener).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
