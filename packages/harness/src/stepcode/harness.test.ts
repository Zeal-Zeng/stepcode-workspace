import { describe, expect, it } from "vitest";
import type {
  HarnessEvent,
  StepCodeCommand,
  StepCodeEvent,
  StepCodeSessionHandle,
  StepCodeTransport,
} from "../types.ts";
import { normalizeStepCodeEvent, StepCodeHarnessAdapter } from "./harness.ts";

describe("normalizeStepCodeEvent", () => {
  it("maps assistant text from a string or block content payload", () => {
    expect(normalizeStepCodeEvent({
      type: "message_end",
      payload: { message: { role: "assistant", content: "plain" } },
    })).toEqual({ type: "assistant_message", text: "plain" });
    expect(normalizeStepCodeEvent({
      type: "message_end",
      payload: { message: { role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } },
    })).toEqual({ type: "assistant_message", text: "a\nb" });
  });

  it("drops non-assistant messages and empty content", () => {
    expect(normalizeStepCodeEvent({
      type: "message_end",
      payload: { message: { role: "user", content: "hi" } },
    })).toBeNull();
    expect(normalizeStepCodeEvent({
      type: "message_end",
      payload: { message: { role: "assistant" } },
    })).toEqual({ type: "assistant_message", text: "" });
  });

  it("maps tool lifecycle to normalized tool events", () => {
    expect(normalizeStepCodeEvent({
      type: "tool_execution_start",
      payload: { toolName: "read" },
    })).toEqual({ type: "tool_start", toolName: "read" });
    expect(normalizeStepCodeEvent({
      type: "tool_execution_end",
      payload: { toolName: "read", isError: true },
    })).toEqual({ type: "tool_end", toolName: "read", isError: true });
    expect(normalizeStepCodeEvent({
      type: "tool_execution_start",
      payload: {},
    })).toEqual({ type: "tool_start", toolName: "tool" });
  });

  it("preserves tool arguments, output, errors and exit codes", () => {
    expect(normalizeStepCodeEvent({
      type: "tool_execution_start",
      payload: { toolCallId: "call_1", toolName: "run_command", args: { command: "printf hello" } },
    })).toEqual({ type: "tool_start", toolName: "run_command", toolCallId: "call_1", input: { command: "printf hello" } });
    expect(normalizeStepCodeEvent({
      type: "tool_execution_end",
      payload: {
        toolCallId: "call_1", toolName: "run_command", isError: false,
        result: { content: [{ type: "text", text: "hello" }], details: { exitCode: 0 } },
      },
    })).toEqual({ type: "tool_end", toolName: "run_command", toolCallId: "call_1", isError: false, output: "hello", exitCode: 0 });
    expect(normalizeStepCodeEvent({
      type: "tool_execution_end",
      payload: {
        toolCallId: "call_2", toolName: "run_command", isError: true,
        result: { content: [{ type: "text", text: "denied" }], details: { exitCode: 2 }, error: { message: "command failed" } },
      },
    })).toEqual({
      type: "tool_end", toolName: "run_command", toolCallId: "call_2", isError: true,
      output: "denied", error: "command failed", exitCode: 2,
    });
  });

  it("maps extension UI dialogs and ignores fire-and-forget notifications", () => {
    expect(normalizeStepCodeEvent({
      type: "extension_ui_request",
      payload: {
        id: "ui-1", method: "confirm", title: "Allow command?", message: "git reset --hard",
        command: "git reset --hard origin/main", timeout: 5000,
      },
    })).toEqual({
      type: "approval_requested",
      requestId: "ui-1",
      method: "confirm",
      title: "Allow command?",
      message: "git reset --hard",
      timeoutMs: 5000,
      details: { command: "git reset --hard origin/main" },
    });
    expect(normalizeStepCodeEvent({
      type: "extension_ui_request", payload: { id: "ui-2", method: "notify", message: "hello" },
    })).toBeNull();
    expect(normalizeStepCodeEvent({
      type: "extension_ui_timeout", payload: { id: "ui-1", method: "confirm" },
    })).toEqual({ type: "approval_expired", requestId: "ui-1" });
  });

  it("maps settle and failure, ignoring unrelated events", () => {
    expect(normalizeStepCodeEvent({ type: "agent_settled", payload: {} })).toEqual({ type: "settled" });
    expect(normalizeStepCodeEvent({ type: "session_failed", payload: { message: "boom" } }))
      .toEqual({ type: "failed", message: JSON.stringify({ message: "boom" }) });
    expect(normalizeStepCodeEvent({ type: "agent_start", payload: {} })).toBeNull();
  });
});

describe("StepCodeHarnessAdapter", () => {
  it("translates prompts and aborts onto the transport and normalizes its events", async () => {
    const session = new RecordingSession("rpc-1");
    const adapter = new StepCodeHarnessAdapter(new RecordingTransport(session));
    const handle = await adapter.startSession({
      workspaceId: "ws_1",
      taskId: null,
      role: "main",
      cwd: "/tmp/ws",
    });
    expect(handle.id).toBe("rpc-1");
    expect(adapter.id).toBe("stepcode");

    const received: HarnessEvent[] = [];
    handle.subscribe((event) => received.push(event));
    await handle.send({ type: "prompt", text: "do it" });
    await handle.send({ type: "abort" });
    await handle.send({ type: "set_model", provider: "step", modelId: "step-3.7-flash" });
    await handle.send({ type: "approval_response", requestId: "ui-1", confirmed: true });

    expect(session.commands).toEqual([
      { type: "prompt", message: "do it" },
      { type: "abort" },
      { type: "set_model", provider: "step", modelId: "step-3.7-flash" },
      { type: "extension_ui_response", id: "ui-1", confirmed: true },
    ]);
    expect(received).toEqual([
      { type: "assistant_message", text: "done" },
      { type: "tool_start", toolName: "read" },
      { type: "tool_end", toolName: "read", isError: false },
      { type: "settled" },
    ]);
  });
});

class RecordingSession implements StepCodeSessionHandle {
  readonly commands: StepCodeCommand[] = [];
  private readonly listeners = new Set<(event: StepCodeEvent) => void>();

  constructor(readonly id: string) {}

  async send(command: StepCodeCommand): Promise<void> {
    this.commands.push(command);
    if (command.type !== "prompt") return;
    const events: StepCodeEvent[] = [
      { type: "agent_start", payload: {} },
      { type: "message_end", payload: { message: { role: "assistant", content: "done" } } },
      { type: "tool_execution_start", payload: { toolName: "read" } },
      { type: "tool_execution_end", payload: { toolName: "read" } },
      { type: "agent_settled", payload: {} },
    ];
    for (const event of events) for (const listener of this.listeners) listener(event);
  }

  subscribe(listener: (event: StepCodeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

class RecordingTransport implements StepCodeTransport {
  readonly name = "recording";

  constructor(private readonly session: RecordingSession) {}

  async startSession(): Promise<StepCodeSessionHandle> {
    return this.session;
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "recording-1" };
  }
}
