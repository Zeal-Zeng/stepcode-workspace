import { afterEach, describe, expect, it } from "vitest";
import type { HarnessEvent, HarnessSessionHandle } from "./types.ts";
import { OpenCodeAdapter } from "./opencode.ts";

interface RecordedRequest {
  path: string;
  method: string;
  search: string;
  headers: Record<string, string>;
  body: unknown;
}

const created: HarnessSessionHandle[] = [];
afterEach(async () => {
  for (const handle of created.splice(0)) await handle.close();
});

describe("OpenCodeAdapter", () => {
  it("creates a V2 session, streams assistant text, and settles from execution events", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server, { model: { providerID: "anthropic", modelID: "claude-sonnet-4" } });
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    await handle.send({ type: "prompt", text: "do it" });
    server.push(textEnded("all done"));
    server.push(executionSucceeded());
    const settled = await recorder.next((event) => event.type === "settled");

    expect(settled).toEqual({ type: "settled" });
    expect(recorder.events).toEqual([
      { type: "assistant_message", text: "all done" },
      { type: "settled" },
    ]);
    expect(server.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/session",
      body: {
        title: "main",
        location: { directory: "/tmp/ws" },
        model: { providerID: "anthropic", id: "claude-sonnet-4" },
      },
    });
    expect(server.requests[0]?.search).toBe("");
    expect(await server.waitForRequest("/api/session/ses_1/prompt")).toMatchObject({
      method: "POST",
      body: { text: "do it" },
    });
  });

  it("reattaches to an existing V2 session instead of creating a new one", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession({ ...options(), resumeSessionId: "ses_1" });
    created.push(handle);
    await server.streamReady;

    expect(handle.id).toBe("ses_1");
    expect(server.requests).toContainEqual(expect.objectContaining({ method: "GET", path: "/api/session/ses_1" }));
    expect(server.requests.filter((request) => request.path === "/api/session")).toHaveLength(0);

    await handle.send({ type: "prompt", text: "continue" });
    expect(await server.waitForRequest("/api/session/ses_1/prompt")).toMatchObject({
      method: "POST",
      body: { text: "continue" },
    });
  });

  it("keeps the native model on resume unless the caller explicitly selects one", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server, { model: { providerID: "anthropic", modelID: "claude-sonnet-4" } });
    const inherited = await adapter.startSession({ ...options(), resumeSessionId: "ses_1" });
    created.push(inherited);
    expect(server.requests.filter((request) => request.path === "/api/session/ses_1/model")).toHaveLength(0);

    const selected = await adapter.startSession({
      ...options(),
      resumeSessionId: "ses_1",
      modelRef: { provider: "step", modelId: "step-3.7-flash" },
    });
    created.push(selected);
    expect(await server.waitForRequest("/api/session/ses_1/model")).toMatchObject({
      method: "POST",
      body: { model: { providerID: "step", id: "step-3.7-flash" } },
    });
  });

  it("fails instead of silently replacing a missing native session", async () => {
    const server = new FakeOpenCodeServer();
    server.resumeStatus = 404;
    const adapter = openCode(server);

    await expect(adapter.startSession({ ...options(), resumeSessionId: "ses_missing" }))
      .rejects.toThrow(/OpenCode could not resume session ses_missing: HTTP 404/);
    expect(server.requests.filter((request) => request.path === "/api/session")).toHaveLength(0);
  });

  it("rejects a native session from another directory", async () => {
    const server = new FakeOpenCodeServer();
    server.resumeDirectory = "/tmp/other";
    const adapter = openCode(server);

    await expect(adapter.startSession({ ...options(), resumeSessionId: "ses_1" }))
      .rejects.toThrow(/belongs to \/tmp\/other, not \/tmp\/ws/);
  });

  it("deduplicates tool lifecycle events and repeated text parts", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    await handle.send({ type: "prompt", text: "do it" });
    server.push(toolInputStarted());
    server.push(toolInputEnded());
    server.push(toolCalled());
    const toolStarted = await recorder.next((event) => event.type === "tool_start");
    server.push(toolSucceeded());
    server.push(toolSucceeded());
    const toolEnded = await recorder.next((event) => event.type === "tool_end");
    server.push(textEnded("calling read"));
    server.push(textEnded("calling read"));
    const said = await recorder.next((event) => event.type === "assistant_message");
    server.push(executionSucceeded());
    await recorder.next((event) => event.type === "settled");

    expect(toolStarted).toEqual({ type: "tool_start", toolName: "read", toolCallId: "call_1", input: { command: "printf hello" } });
    expect(toolEnded).toEqual({ type: "tool_end", toolName: "read", toolCallId: "call_1", isError: false });
    expect(said).toEqual({ type: "assistant_message", text: "calling read" });
    expect(recorder.events.filter((event) => event.type === "tool_end")).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "assistant_message")).toHaveLength(1);
  });

  it("preserves command input, output and exit code in tool lifecycle events", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    await handle.send({ type: "prompt", text: "do it" });
    server.push(toolInputStarted());
    server.push(toolInputEnded());
    const started = await recorder.next((event) => event.type === "tool_start");
    server.push(toolSucceeded({
      content: [{ type: "text", text: "hello" }],
      metadata: { exit: 0, truncated: false },
    }));
    const ended = await recorder.next((event) => event.type === "tool_end");
    server.push(executionSucceeded());
    await recorder.next((event) => event.type === "settled");

    expect(started).toEqual({ type: "tool_start", toolName: "read", toolCallId: "call_1", input: { command: "printf hello" } });
    expect(ended).toEqual({ type: "tool_end", toolName: "read", toolCallId: "call_1", isError: false, output: "hello", exitCode: 0 });
  });

  it("preserves tool errors and non-zero exit codes", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    await handle.send({ type: "prompt", text: "do it" });
    server.push(toolInputStarted());
    server.push(toolInputEnded(JSON.stringify({ command: "exit 2" })));
    await recorder.next((event) => event.type === "tool_start");
    server.push(toolFailed({
      content: [{ type: "text", text: "permission denied" }],
      error: { type: "ToolError", message: "command rejected" },
      metadata: { exit: 2 },
    }));
    const ended = await recorder.next((event) => event.type === "tool_end");
    server.push(executionSucceeded());
    await recorder.next((event) => event.type === "settled");

    expect(ended).toEqual({
      type: "tool_end", toolName: "read", toolCallId: "call_1", isError: true,
      output: "permission denied", error: "command rejected", exitCode: 2,
    });
  });

  it("reports an execution failure from the event stream", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    await handle.send({ type: "prompt", text: "do it" });
    server.push(executionFailed({ type: "ProviderError", message: "rate limited" }));
    await recorder.next((event) => event.type === "failed");

    expect(recorder.events).toContainEqual({ type: "failed", message: "rate limited" });
    expect(recorder.events).not.toContainEqual({ type: "settled" });
  });

  it("answers V2 permission requests according to the permission mode", async () => {
    const server = new FakeOpenCodeServer();
    const denyServer = new FakeOpenCodeServer();
    const defaultServer = new FakeOpenCodeServer();
    await adapterAndStream(server, "allow");
    await adapterAndStream(denyServer, "deny");
    const defaultHandle = await openCode(defaultServer).startSession(options());
    created.push(defaultHandle);
    await defaultServer.streamReady;
    const permission = permissionAsked();

    server.push(permission);
    denyServer.push(permission);
    defaultServer.push(permission);
    const allowed = await server.waitForRequest("/api/session/ses_1/permission/perm_1/reply");
    const rejected = await denyServer.waitForRequest("/api/session/ses_1/permission/perm_1/reply");
    const defaultDecision = await defaultServer.waitForRequest("/api/session/ses_1/permission/perm_1/reply");

    expect(allowed.body).toEqual({ decision: "once" });
    expect(rejected.body).toEqual({ decision: "reject" });
    expect(defaultDecision.body).toEqual({ decision: "reject" });
  });

  it("switches the model through the V2 session model endpoint", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server, { model: { providerID: "anthropic", modelID: "claude-sonnet-4" } });
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;

    await handle.send({ type: "set_model", provider: "step", modelId: "step-3.7-flash" });
    await handle.send({ type: "prompt", text: "second" });

    expect(await server.waitForRequest("/api/session/ses_1/model")).toMatchObject({
      method: "POST",
      body: { model: { providerID: "step", id: "step-3.7-flash" } },
    });
    expect(await server.waitForRequest("/api/session/ses_1/prompt")).toMatchObject({ body: { text: "second" } });
    expect(server.requests.filter((request) => request.path === "/api/session")).toHaveLength(1);
  });

  it("interrupts through the V2 session interrupt endpoint", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;

    await handle.send({ type: "abort" });

    expect(await server.waitForRequest("/api/session/ses_1/interrupt")).toMatchObject({
      method: "POST",
      search: "?resume=false",
    });
  });

  it("fails fast when the server cannot create a session", async () => {
    const server = new FakeOpenCodeServer();
    server.createStatus = 503;
    const adapter = openCode(server);

    await expect(adapter.startSession(options())).rejects.toThrow(/OpenCode could not create a session: HTTP 503/);
  });

  it("reports prompt HTTP failures through the harness event stream", async () => {
    const server = new FakeOpenCodeServer();
    server.promptStatus = 503;
    const adapter = openCode(server);
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    const recorder = new EventRecorder(handle);

    await handle.send({ type: "prompt", text: "do it" });

    expect(recorder.events).toEqual([{ type: "failed", message: "OpenCode prompt failed: HTTP 503 engine busy" }]);
  });

  it("reports server health from the V2 config endpoint", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = openCode(server);
    await expect(adapter.healthCheck()).resolves.toEqual({ ok: true });
    server.configStatus = 500;
    await expect(adapter.healthCheck()).resolves.toEqual({ ok: false, message: "HTTP 500" });
  });

  it("authenticates every V2 request when Basic Auth credentials are configured", async () => {
    const server = new FakeOpenCodeServer();
    const adapter = new OpenCodeAdapter({
      serverUrl: server.url,
      fetch: server.handle,
      username: "opencode",
      password: "secret",
    });
    const handle = await adapter.startSession(options());
    created.push(handle);
    await server.streamReady;
    await handle.send({ type: "prompt", text: "do it" });
    await handle.send({ type: "abort" });
    await adapter.healthCheck();

    const expected = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((request) => request.headers.authorization === expected)).toBe(true);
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

function textEnded(text: string): unknown {
  return {
    type: "session.text.ended",
    data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", ordinal: 0, text },
  };
}

function toolInputStarted(): unknown {
  return {
    type: "session.tool.input.started",
    data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", name: "read" },
  };
}

function toolInputEnded(text = JSON.stringify({ command: "printf hello" })): unknown {
  return {
    type: "session.tool.input.ended",
    data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", text },
  };
}

function toolCalled(): unknown {
  return {
    type: "session.tool.called",
    data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", input: { command: "printf hello" }, executed: true },
  };
}

function toolSucceeded(extra: Record<string, unknown> = {}): unknown {
  return {
    type: "session.tool.success",
    data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", content: [], executed: true, ...extra },
  };
}

function toolFailed(extra: Record<string, unknown> = {}): unknown {
  return {
    type: "session.tool.failed",
    data: {
      sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1",
      error: { type: "ToolError", message: "command failed" }, executed: true, ...extra,
    },
  };
}

function executionSucceeded(): unknown {
  return { type: "session.execution.succeeded", data: { sessionID: "ses_1" } };
}

function executionFailed(error: Record<string, unknown>): unknown {
  return { type: "session.execution.failed", data: { sessionID: "ses_1", error } };
}

function permissionAsked(): unknown {
  return {
    type: "permission.asked",
    data: { id: "perm_1", sessionID: "ses_1", action: "bash", resources: ["/tmp/ws"] },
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
  resumeStatus = 200;
  resumeDirectory = "/tmp/ws";
  configStatus = 200;
  promptStatus = 200;
  private resolveStreamReady!: () => void;
  private stream: ReadableStreamDefaultController<Uint8Array> | undefined;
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
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    this.requests.push(request);
    for (const waiter of [...this.requestWaiters]) {
      if (waiter.path !== request.path) continue;
      this.requestWaiters.splice(this.requestWaiters.indexOf(waiter), 1);
      waiter.resolve(request);
    }

    if (method === "POST" && url.pathname === "/api/session") {
      return this.createStatus === 200
        ? json({ data: { id: "ses_1", location: { directory: "/tmp/ws" } } })
        : new Response("engine busy", { status: this.createStatus });
    }
    if (method === "GET" && /^\/api\/session\/[^/]+$/.test(url.pathname)) {
      return this.resumeStatus === 200
        ? json({ data: { id: url.pathname.slice("/api/session/".length), location: { directory: this.resumeDirectory } } })
        : new Response("session missing", { status: this.resumeStatus });
    }
    if (method === "GET" && url.pathname === "/api/event") return this.openStream();
    if (method === "GET" && url.pathname === "/api/config") {
      return this.configStatus === 200 ? json([]) : new Response("", { status: this.configStatus });
    }
    if (method === "POST" && url.pathname === "/api/session/ses_1/prompt") {
      if (this.promptStatus !== 200) return new Response("engine busy", { status: this.promptStatus });
      return json({
        data: { id: "msg_user", sessionID: "ses_1", type: "user", payload: { text: "do it" }, delivery: "steer" },
      });
    }
    if (method === "POST" && url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 });
    if (method === "POST" && url.pathname === "/api/session/ses_1/interrupt") return json({ data: { interrupted: true } });
    if (method === "POST" && url.pathname === "/api/session/ses_1/permission/perm_1/reply") {
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  };

  push(event: unknown): void {
    this.stream?.enqueue(this.encoder.encode(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`));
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
