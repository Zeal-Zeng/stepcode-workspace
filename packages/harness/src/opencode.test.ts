import { afterEach, describe, expect, it } from "vitest";
import type { HarnessEvent, HarnessSessionHandle } from "./types.ts";
import { OpenCodeAdapter } from "./opencode.ts";

interface RecordedRequest {
  path: string;
  method: string;
  search: string;
  body: unknown;
}

const created: HarnessSessionHandle[] = [];
afterEach(async () => {
  for (const handle of created.splice(0)) await handle.close();
});

describe("OpenCodeAdapter", () => {
  it("creates a session, streams assistant text, and settles from the prompt response", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server, { model: { providerID: "anthropic", modelID: "claude-sonnet-4" } });
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;

    const recorder = new EventRecorder(handle);
    await handle.send({ type: "prompt", text: "do it" });

    expect(recorder.events).toEqual([
      { type: "assistant_message", text: "all done" },
      { type: "settled" },
    ]);
    expect(server.requests[0]).toMatchObject({ method: "POST", path: "/session" });
    expect(server.requests[0]?.search).toContain("directory=%2Ftmp%2Fws");
    expect(await server.waitForRequest("/session/ses_1/message")).toMatchObject({
      method: "POST",
      body: { parts: [{ type: "text", text: "do it" }], model: { providerID: "anthropic", modelID: "claude-sonnet-4" } },
    });
  });

  it("deduplicates tool lifecycle events by call id and repeated text parts", async () => {
    const server = new FakeOpenCodeServer();
    server.holdMessage = true;
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    const settled = recorder.next((event) => event.type === "settled");
    const sent = handle.send({ type: "prompt", text: "do it" });
    server.push(toolPart("pending"));
    server.push(toolPart("running"));
    const toolStarted = await recorder.next((event) => event.type === "tool_start");
    server.push(toolPart("completed"));
    server.push(toolPart("completed"));
    const toolEnded = await recorder.next((event) => event.type === "tool_end");
    server.push(textPart("calling read"));
    server.push(textPart("calling read"));
    const said = await recorder.next((event) => event.type === "assistant_message");
    server.release();
    await sent;
    await settled;

    expect(toolStarted).toEqual({ type: "tool_start", toolName: "read", toolCallId: "call_1" });
    expect(toolEnded).toEqual({ type: "tool_end", toolName: "read", toolCallId: "call_1", isError: false });
    expect(said).toEqual({ type: "assistant_message", text: "calling read" });
    expect(recorder.events.filter((event) => event.type === "tool_end")).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "assistant_message")).toHaveLength(1);
  });

  it("preserves command input, output and exit code in tool lifecycle events", async () => {
    const server = new FakeOpenCodeServer();
    server.holdMessage = true;
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    const settled = recorder.next((event) => event.type === "settled");
    const sent = handle.send({ type: "prompt", text: "do it" });
    server.push(toolPart("pending", { input: { command: "printf hello" } }));
    const started = await recorder.next((event) => event.type === "tool_start");
    server.push(toolPart("completed", {
      input: { command: "printf hello" },
      content: [{ type: "text", text: "hello" }],
      metadata: { exit: 0, truncated: false },
    }));
    const ended = await recorder.next((event) => event.type === "tool_end");
    server.release();
    await sent;
    await settled;

    expect(started).toEqual({ type: "tool_start", toolName: "read", toolCallId: "call_1", input: { command: "printf hello" } });
    expect(ended).toEqual({ type: "tool_end", toolName: "read", toolCallId: "call_1", isError: false, output: "hello", exitCode: 0 });
  });

  it("preserves tool errors and non-zero exit codes", async () => {
    const server = new FakeOpenCodeServer();
    server.holdMessage = true;
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    const settled = recorder.next((event) => event.type === "settled");
    const sent = handle.send({ type: "prompt", text: "do it" });
    server.push(toolPart("pending", { input: { command: "exit 2" } }));
    await recorder.next((event) => event.type === "tool_start");
    server.push(toolPart("error", {
      input: { command: "exit 2" },
      content: [{ type: "text", text: "permission denied" }],
      error: { name: "ToolError", data: { message: "command rejected" } },
      metadata: { exit: 2 },
    }));
    const ended = await recorder.next((event) => event.type === "tool_end");
    server.release();
    await sent;
    await settled;

    expect(ended).toEqual({
      type: "tool_end", toolName: "read", toolCallId: "call_1", isError: true,
      output: "permission denied", error: "command rejected", exitCode: 2,
    });
  });

  it("reports a session error from the event stream as a failure", async () => {
    const server = new FakeOpenCodeServer();
    server.holdMessage = true;
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    const failed = recorder.next((event) => event.type === "failed");
    const sent = handle.send({ type: "prompt", text: "do it" });
    server.push({
      type: "session.error",
      properties: { sessionID: "ses_1", error: { name: "ProviderError", data: { message: "rate limited" } } },
    });
    await failed;
    server.release();
    await sent;

    expect(recorder.events).toContainEqual({ type: "failed", message: "rate limited" });
    expect(recorder.events).not.toContainEqual({ type: "settled" });
  });

  it("answers permission requests according to the permission mode", async () => {
    const server = new FakeOpenCodeServer();
    const denyServer = new FakeOpenCodeServer();
    await adapterAndStream(server, "allow");
    await adapterAndStream(denyServer, "deny");
    const permission = { type: "permission.updated", properties: { sessionID: "ses_1", id: "perm_1" } };

    server.push(permission);
    denyServer.push(permission);
    const allowed = await server.waitForRequest("/session/ses_1/permissions/perm_1");
    const rejected = await denyServer.waitForRequest("/session/ses_1/permissions/perm_1");

    expect(allowed.body).toEqual({ response: "once" });
    expect(rejected.body).toEqual({ response: "reject" });
  });

  it("switches the model for subsequent prompts without a new session", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server, { model: { providerID: "anthropic", modelID: "claude-sonnet-4" } });
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;

    await handle.send({ type: "prompt", text: "first" });
    expect(server.requests.filter((request) => request.path === "/session/ses_1/message").at(-1)?.body).toMatchObject({
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    });

    await handle.send({ type: "set_model", provider: "step", modelId: "step-3.7-flash" });
    await handle.send({ type: "prompt", text: "second" });
    expect(server.requests.filter((request) => request.path === "/session/ses_1/message").at(-1)?.body).toMatchObject({
      model: { providerID: "step", modelID: "step-3.7-flash" },
    });
    expect(server.requests.filter((request) => request.path === "/session")).toHaveLength(1);
  });

  it("aborts through the session abort endpoint", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;

    await handle.send({ type: "abort" });

    expect(await server.waitForRequest("/session/ses_1/abort")).toMatchObject({ method: "POST" });
  });

  it("fails fast when the server cannot create a session", async () => {
    const server = new FakeOpenCodeServer();
    server.createStatus = 503;
    const adapter = openCode(server);

    await expect(adapter.startSession(options())).rejects.toThrow(/OpenCode could not create a session: HTTP 503/);
  });

  it("reports server health from the config endpoint", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    await expect(adapter.healthCheck()).resolves.toEqual({ ok: true });
    server.configStatus = 500;
    await expect(adapter.healthCheck()).resolves.toEqual({ ok: false, message: "HTTP 500" });
  });
});

function options() {
  return { workspaceId: "ws_1", taskId: null, role: "main" as const, cwd: "/tmp/ws" };
}

function openCode(server: FakeOpenCodeServer, extra: { model?: { providerID: string; modelID: string } } = {}): OpenCodeAdapter {
  return new OpenCodeAdapter({ serverUrl: server.url, fetch: server.handle, ...extra });
}

async function adapterAndStream(server: FakeOpenCodeServer, mode: "allow" | "deny"): Promise<HarnessSessionHandle> {
  const adapter = new OpenCodeAdapter({ serverUrl: server.url, fetch: server.handle, permissionMode: mode });
  const handle = await adapter.startSession(options());
  created.push(handle);
  await server.streamReady;
  return handle;
}

function textPart(text: string): unknown {
  return {
    type: "message.part.updated",
    properties: { part: { sessionID: "ses_1", type: "text", id: `prt_${text}`, text, time: { start: 1, end: 2 } } },
  };
}

function toolPart(status: string, state: Record<string, unknown> = {}): unknown {
  return {
    type: "message.part.updated",
    properties: { part: { sessionID: "ses_1", type: "tool", callID: "call_1", tool: "read", state: { status, ...state } } },
  };
}

class EventRecorder {
  readonly events: HarnessEvent[] = [];
  private readonly waiters: { match: (event: HarnessEvent) => boolean; resolve: () => void }[] = [];

  constructor(handle: HarnessSessionHandle) {
    handle.subscribe((event) => {
      this.events.push(event);
      for (const waiter of [...this.waiters]) {
        if (!waiter.match(event)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    });
  }

  next(match: (event: HarnessEvent) => boolean): Promise<HarnessEvent> {
    const seen = this.events.find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise<HarnessEvent>((resolve) => {
      const waiter = {
        match,
        resolve: () => {
          const event = this.events.find(match);
          if (event) resolve(event);
        },
      };
      this.waiters.push(waiter);
    });
  }

}

class FakeOpenCodeServer {
  readonly url = "http://127.0.0.1:4096";
  readonly requests: RecordedRequest[] = [];
  readonly streamReady: Promise<void>;
  createStatus = 200;
  configStatus = 200;
  holdMessage = false;
  promptText = "all done";
  private resolveStreamReady!: () => void;
  private stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  private resolveMessage: (() => void) | undefined;
  private readonly encoder = new TextEncoder();
  private readonly requestWaiters: { path: string; resolve: (request: RecordedRequest) => void }[] = [];

  constructor() {
    this.streamReady = new Promise<void>((resolve) => {
      this.resolveStreamReady = resolve;
    });
  }

  readonly handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const request: RecordedRequest = {
      path: url.pathname,
      method,
      search: url.search,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    this.requests.push(request);
    for (const waiter of [...this.requestWaiters]) {
      if (waiter.path !== request.path) continue;
      this.requestWaiters.splice(this.requestWaiters.indexOf(waiter), 1);
      waiter.resolve(request);
    }

    if (method === "POST" && url.pathname === "/session") {
      return this.createStatus === 200
        ? json({ id: "ses_1" })
        : new Response("engine busy", { status: this.createStatus });
    }
    if (method === "GET" && url.pathname === "/event") return this.openStream();
    if (method === "GET" && url.pathname === "/config") {
      return this.configStatus === 200 ? json({}) : new Response("", { status: this.configStatus });
    }
    if (method === "POST" && url.pathname === "/session/ses_1/message") {
      if (this.holdMessage) await new Promise<void>((resolve) => { this.resolveMessage = resolve; });
      return json({ parts: [{ type: "text", text: this.promptText }] });
    }
    return new Response("", { status: 200 });
  };

  push(event: unknown): void {
    this.stream?.enqueue(this.encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  }

  release(): void {
    this.holdMessage = false;
    this.resolveMessage?.();
    this.resolveMessage = undefined;
  }

  waitForRequest(path: string): Promise<RecordedRequest> {
    const seen = this.requests.find((request) => request.path === path);
    if (seen) return Promise.resolve(seen);
    return new Promise<RecordedRequest>((resolve) => {
      this.requestWaiters.push({ path, resolve });
    });
  }

  private openStream(): Response {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.stream = controller;
        this.resolveStreamReady();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}
