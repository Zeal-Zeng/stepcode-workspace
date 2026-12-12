import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  buildRpcArgs,
  createRpcStepCodeAdapter,
  serializeRpcCommand,
  type RpcChildProcess,
  type RpcStepCodeAdapterOptions,
} from "./rpc.ts";
import type { StartSessionOptions, StepCodeCommand } from "../types.ts";

class FakeChild extends EventEmitter implements RpcChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 1234;
  readonly writes: string[] = [];
  readonly signals: NodeJS.Signals[] = [];
  exited = false;
  respondToAbort = true;
  ignoreTerm = false;
  constructor(autoSpawn = true) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.writes.push(text);
      for (const line of text.split("\n").slice(0, -1)) {
        const command = JSON.parse(line) as StepCodeCommand;
        if (command.type === "abort" && this.respondToAbort) this.respond(command);
      }
    });
    if (autoSpawn) queueMicrotask(() => this.emit("spawn"));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (!this.exited && (signal === "SIGKILL" || !this.ignoreTerm)) {
      this.exited = true;
      queueMicrotask(() => this.emit("exit", null, signal));
    }
    return true;
  }

  respond(command: StepCodeCommand, success = true): void {
    this.stdout.write(JSON.stringify({ type: "response", command: command.type, id: command.id, success }) + "\n");
  }

  event(type: string, payload: Record<string, unknown> = {}): void {
    this.stdout.write(JSON.stringify({ type, payload }) + "\n");
  }

  close(): void {
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
  }
}

const startOptions: StartSessionOptions = {
  workspaceId: "ws-1",
  taskId: "task-1",
  role: "main",
  cwd: "/tmp/workspace",
};

async function setup(options: RpcStepCodeAdapterOptions = {}) {
  const child = new FakeChild();
  const spawn = vi.fn(() => child);
  const adapter = createRpcStepCodeAdapter({ spawn, now: () => new Date("2026-11-30T00:00:00Z"), ...options });
  const session = await adapter.startSession(startOptions);
  return { adapter, child, session, spawn };
}

describe("RPC serialization and startup", () => {
  it("serializes one LF-terminated command with Unicode separators escaped", () => {
    expect(serializeRpcCommand({ type: "prompt", message: "a\u2028b\u2029c" }, "req-1"))
      .toBe('{"type":"prompt","message":"a\\u2028b\\u2029c","id":"req-1"}\n');
    expect(buildRpcArgs({ ...startOptions, model: "provider/model", args: ["-e", "/tmp/ext.ts"] }))
      .toEqual(["--mode", "rpc", "--include-live-events", "--cwd", "/tmp/workspace", "--model", "provider/model", "-e", "/tmp/ext.ts"]);
    expect(buildRpcArgs({ ...startOptions, model: "legacy-model", modelRef: { provider: "step", modelId: "step-3.7-flash" } }))
      .toEqual(["--mode", "rpc", "--include-live-events", "--cwd", "/tmp/workspace", "--provider", "step", "--model", "step-3.7-flash"]);
    expect(buildRpcArgs({ ...startOptions, modelRef: { provider: "openai", modelId: "gpt-5.1" } }))
      .toEqual(["--mode", "rpc", "--include-live-events", "--cwd", "/tmp/workspace", "--provider", "openai", "--model", "gpt-5.1"]);
  });

  it("spawns the RPC command with merged environment and child isolation flags", async () => {
    const child = new FakeChild();
    const spawn = vi.fn(() => child);
    const adapter = createRpcStepCodeAdapter({ spawn, executable: "/custom/step" });
    const session = await adapter.startSession({ ...startOptions, role: "child", env: { CUSTOM: "yes" } });
    expect(spawn).toHaveBeenCalledWith("/custom/step", buildRpcArgs(startOptions), expect.objectContaining({
      cwd: startOptions.cwd,
      env: expect.objectContaining({ CUSTOM: "yes", STEPCODE_SUBAGENT_CHILD: "1", STEP_DISABLE_WORKFLOW: "1", STEP_DISABLE_CRON: "1", STEP_DISABLE_GOAL: "1" }),
      stdio: ["pipe", "pipe", "pipe"],
    }));
    await session.close();
    child.close();
  });

  it("rejects spawn errors without leaving a live process", async () => {
    const child = new FakeChild(false);
    const spawn = () => {
      setImmediate(() => child.emit("error", new Error("ENOENT")));
      return child;
    };
    const adapter = createRpcStepCodeAdapter({ spawn });
    await expect(adapter.startSession(startOptions)).rejects.toMatchObject({ code: "process_exit" });
    expect(child.signals).toEqual(["SIGKILL"]);
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
  });
});

describe("RpcStepCodeSession", () => {
  it("correlates out-of-order responses and streams events with LF-only decoding", async () => {
    const { child, session } = await setup();
    const listener = vi.fn();
    const unsubscribe = session.subscribe(listener);
    const first = session.send({ type: "get_messages" });
    const second = session.send({ type: "get_state", id: "custom-id" });
    expect(child.writes[0]).toBe('{"type":"get_messages","id":"rpc-1"}\n');
    expect(child.writes[1]).toBe('{"type":"get_state","id":"custom-id"}\n');
    child.respond({ type: "get_state", id: "custom-id" });
    child.respond({ type: "get_messages", id: "rpc-1" });
    await Promise.all([first, second]);

    const line = JSON.stringify({ type: "message_update", runId: "run-1", payload: { text: "x\u2028y\u2029z" } }) + "\n";
    const bytes = Buffer.from(line);
    child.stdout.write(bytes.subarray(0, 17));
    child.stdout.write(bytes.subarray(17));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]).toEqual({
      type: "message_update", sessionId: session.id, runId: "run-1", timestamp: "2026-11-30T00:00:00.000Z",
      payload: { text: "x\u2028y\u2029z" },
    });
    const replay = vi.fn();
    session.subscribe(replay);
    expect(replay).toHaveBeenCalledTimes(1);
    unsubscribe();
    child.event("agent_settled");
    expect(listener).toHaveBeenCalledTimes(1);
    await session.close();
    child.close();
  });

  it("rejects failed responses and duplicate ids", async () => {
    const { child, session } = await setup();
    const failed = session.send({ type: "prompt", id: "p1", message: "hello" });
    child.respond({ type: "prompt", id: "p1" }, false);
    await expect(failed).rejects.toMatchObject({ code: "command_failed", commandId: "p1" });
    const pending = session.send({ type: "get_state", id: "duplicate" });
    await expect(session.send({ type: "get_tree", id: "duplicate" })).rejects.toMatchObject({ code: "protocol" });
    child.respond({ type: "get_state", id: "duplicate" });
    await pending;
    await session.close();
    child.close();
  });

  it("times out requests, rejects pending work on exit, and cleans up", async () => {
    const { child, session } = await setup({ commandTimeoutMs: 50, shutdownTimeoutMs: 20 });
    vi.useFakeTimers();
    try {
      const pending = session.send({ type: "get_state" });
      const assertion = expect(pending).rejects.toMatchObject({ code: "timeout", commandId: "rpc-1" });
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
      const next = session.send({ type: "get_tree" });
      const exited = expect(next).rejects.toMatchObject({ code: "process_exit" });
      child.exited = true;
      child.emit("exit", 1, null);
      await exited;
    } finally {
      vi.useRealTimers();
    }
    await session.close();
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    child.close();
  });

  it("sends abort before graceful close and escalates an unresponsive child to SIGKILL", async () => {
    const { child, session } = await setup({ shutdownTimeoutMs: 10 });
    await session.close();
    expect(child.writes.map((line) => (JSON.parse(line) as StepCodeCommand).type)).toEqual(["abort"]);
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(child.stdin.destroyed).toBe(true);
    await expect(session.send({ type: "get_state" })).rejects.toMatchObject({ code: "closed" });

    const stubborn = new FakeChild();
    stubborn.ignoreTerm = true;
    const adapter = createRpcStepCodeAdapter({ spawn: () => stubborn, shutdownTimeoutMs: 10 });
    const second = await adapter.startSession(startOptions);
    await second.close();
    expect(stubborn.signals).toEqual(["SIGTERM", "SIGKILL"]);
    child.close();
    stubborn.close();
  });

  it("answers extension UI dialogs without waiting for a command response", async () => {
    const { child, session } = await setup({ extensionUiTimeoutMs: 30 });
    const listener = vi.fn();
    session.subscribe(listener);
    vi.useFakeTimers();
    try {
      child.stdout.write(JSON.stringify({
        type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Allow command?",
      }) + "\n");
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({
        type: "extension_ui_request",
        payload: expect.objectContaining({ id: "ui-1", method: "confirm" }),
      }));

      await session.send({ type: "extension_ui_response", id: "ui-1", confirmed: true });
      expect(child.writes.map((line) => JSON.parse(line))).toContainEqual({
        type: "extension_ui_response", id: "ui-1", confirmed: true,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(child.writes.map((line) => JSON.parse(line))).not.toContainEqual({
        type: "extension_ui_response", id: "ui-1", cancelled: true,
      });

      child.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "ui-2", method: "notify", message: "hello" }) + "\n");
      await vi.advanceTimersByTimeAsync(100);
      expect(child.writes.map((line) => JSON.parse(line))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
    await session.close();
    child.close();
  });

  it("rejects unanswered extension UI dialogs after the configured timeout", async () => {
    const { child, session } = await setup({ extensionUiTimeoutMs: 20 });
    const listener = vi.fn();
    session.subscribe(listener);
    vi.useFakeTimers();
    try {
      child.stdout.write(JSON.stringify({
        type: "extension_ui_request", id: "ui-timeout", method: "select", title: "Pick", options: ["A", "B"],
      }) + "\n");
      await vi.advanceTimersByTimeAsync(20);
      expect(child.writes.map((line) => JSON.parse(line))).toContainEqual({
        type: "extension_ui_response", id: "ui-timeout", cancelled: true,
      });
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({
        type: "extension_ui_timeout",
        payload: { id: "ui-timeout", method: "select" },
      }));
    } finally {
      vi.useRealTimers();
    }
    await session.close();
    child.close();
  });

  it("turns malformed protocol output into a session failure and terminates the child", async () => {
    const { child, session } = await setup({ shutdownTimeoutMs: 10 });
    const listener = vi.fn();
    session.subscribe(listener);
    child.stdout.write('{bad json}\n');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "session_failed" })));
    await session.close();
    expect(child.signals).toEqual(["SIGTERM"]);
    child.close();
  });
});
