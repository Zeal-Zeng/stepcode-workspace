import type {
  HarnessAdapter,
  HarnessEvent,
  HarnessHealth,
  HarnessInput,
  HarnessSessionHandle,
  StartSessionOptions,
} from "./types.ts";

export type OpenCodePermissionMode = "allow" | "deny";

export interface OpenCodeAdapterOptions {
  /** Base URL of `opencode serve`, e.g. `http://127.0.0.1:4096`. */
  serverUrl?: string;
  /** Default model for new sessions, written as `providerID/modelID`. */
  model?: { providerID: string; modelID: string };
  /**
   * How tool permission requests are answered. Defaults to `deny`; `allow`
   * must be explicitly enabled for non-interactive tool execution.
   */
  permissionMode?: OpenCodePermissionMode;
  /** Optional Basic Auth credentials for a password-protected server. */
  username?: string;
  password?: string;
  /** Timeout for control calls (create/abort/permission/health). */
  requestTimeoutMs?: number;
  /** Test seam; defaults to the global fetch. */
  fetch?: typeof fetch;
}

const DEFAULT_SERVER_URL = "http://127.0.0.1:4096";

type OpenCodeModel = { providerID: string; modelID: string };

/**
 * Runs sessions on an OpenCode V2 server over its HTTP API plus the `/api/event`
 * SSE stream. No SDK dependency, no CLI subprocess per turn.
 */
export class OpenCodeAdapter implements HarnessAdapter {
  readonly id = "opencode";
  readonly name = "opencode-server";
  private readonly serverUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly permissionMode: OpenCodePermissionMode;
  private readonly model: OpenCodeModel | undefined;
  private readonly headers: Record<string, string>;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.serverUrl = (options.serverUrl ?? DEFAULT_SERVER_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.permissionMode = options.permissionMode ?? "deny";
    this.model = options.model;
    this.headers = options.password
      ? { authorization: `Basic ${Buffer.from(`${options.username ?? "opencode"}:${options.password}`).toString("base64")}` }
      : {};
  }

  private headersWith(extra: Record<string, string> = {}): Record<string, string> {
    return { ...this.headers, ...extra };
  }

  async startSession(options: StartSessionOptions): Promise<HarnessSessionHandle> {
    // A resumed session keeps its native model unless the caller explicitly
    // selects one. New sessions may use the adapter's configured default.
    const model = options.modelRef
      ? modelFromRef(options.modelRef)
      : options.resumeSessionId ? undefined : this.model;
    let sessionId: string;
    if (options.resumeSessionId) {
      const response = await this.fetchImpl.call(
        globalThis,
        apiUrl(this.serverUrl, `/session/${encodeURIComponent(options.resumeSessionId)}`),
        { headers: this.headersWith({ accept: "application/json" }), signal: AbortSignal.timeout(this.requestTimeoutMs) },
      );
      if (!response.ok) {
        throw new Error(`OpenCode could not resume session ${options.resumeSessionId}: HTTP ${response.status} ${await response.text()}`.trim());
      }
      const resumed = sessionInfo(await response.json());
      const directory = sessionDirectory(resumed);
      if (directory && directory !== options.cwd) {
        throw new Error(`OpenCode session ${options.resumeSessionId} belongs to ${directory}, not ${options.cwd}`);
      }
      sessionId = resumed.id;
      if (model) await setSessionModel(this.serverUrl, this.fetchImpl, sessionId, model, this.requestTimeoutMs, this.headers);
    } else {
      const response = await this.fetchImpl.call(
        globalThis,
        apiUrl(this.serverUrl, "/session"),
        {
          method: "POST",
          headers: this.headersWith({ "content-type": "application/json" }),
          body: JSON.stringify({
            title: options.taskId ?? options.role,
            location: { directory: options.cwd },
            ...(model ? { model: apiModel(model) } : {}),
          }),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        },
      );
      if (!response.ok) {
        throw new Error(`OpenCode could not create a session: HTTP ${response.status} ${await response.text()}`.trim());
      }
      sessionId = sessionInfo(await response.json()).id;
    }
    const session = new OpenCodeSession({
      sessionId,
      serverUrl: this.serverUrl,
      fetchImpl: this.fetchImpl,
      requestTimeoutMs: this.requestTimeoutMs,
      permissionMode: this.permissionMode,
      headers: this.headers,
    });
    session.openStream();
    return session;
  }

  async healthCheck(): Promise<HarnessHealth> {
    try {
      const response = await this.fetchImpl.call(globalThis, apiUrl(this.serverUrl, "/config"), {
        headers: this.headersWith({ accept: "application/json" }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      return response.ok ? { ok: true } : { ok: false, message: `HTTP ${response.status}` };
    } catch (error: unknown) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}

interface OpenCodeSessionOptions {
  sessionId: string;
  serverUrl: string;
  fetchImpl: typeof fetch;
  requestTimeoutMs: number;
  permissionMode: OpenCodePermissionMode;
  headers: Record<string, string>;
}

class OpenCodeSession implements HarnessSessionHandle {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly options: OpenCodeSessionOptions;
  private readonly finishedTextParts = new Set<string>();
  private readonly finishedTools = new Set<string>();
  private readonly activeTools = new Set<string>();
  private readonly toolNames = new Map<string, string>();
  private readonly textDeltas = new Map<string, string>();
  private stream: AbortController | undefined;
  private inTurn = false;
  private closed = false;

  constructor(options: OpenCodeSessionOptions) {
    this.options = options;
  }

  private headersWith(extra: Record<string, string> = {}): Record<string, string> {
    return { ...this.options.headers, ...extra };
  }

  get id(): string {
    return this.options.sessionId;
  }

  send(input: HarnessInput): Promise<void> {
    switch (input.type) {
      case "abort":
        return this.abort();
      case "set_model":
        return setSessionModel(
          this.options.serverUrl,
          this.options.fetchImpl,
          this.id,
          { providerID: input.provider, modelID: input.modelId },
          this.options.requestTimeoutMs,
          this.options.headers,
        );
      case "prompt":
        return this.prompt(input.text);
      case "approval_response":
        // OpenCode permission requests are answered by the adapter's native policy.
        return Promise.resolve();
    }
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.inTurn) await this.abort().catch(() => undefined);
    this.stream?.abort();
    this.stream = undefined;
    this.listeners.clear();
  }

  openStream(): void {
    this.stream = new AbortController();
    void this.consume(this.stream.signal).catch((error: unknown) => {
      if (this.closed) return;
      this.emit({ type: "failed", message: `OpenCode event stream stopped: ${error instanceof Error ? error.message : String(error)}` });
    });
  }

  private async consume(signal: AbortSignal): Promise<void> {
    const response = await this.options.fetchImpl.call(
      globalThis,
      apiUrl(this.options.serverUrl, "/event"),
      { headers: this.headersWith({ accept: "text/event-stream" }), signal },
    );
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        this.handleFrame(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
    }
  }

  private handleFrame(frame: string): void {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data) return;
    try {
      this.handleEvent(JSON.parse(data) as unknown);
    } catch {
      // A malformed frame must not tear down the stream.
    }
  }

  private handleEvent(raw: unknown): void {
    if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.data)) return;
    const data = raw.data;
    if (typeof data.sessionID === "string" && data.sessionID !== this.id) return;

    switch (raw.type) {
      case "session.text.delta":
        this.handleTextDelta(data);
        return;
      case "session.text.ended":
        this.handleTextEnded(data);
        return;
      case "session.tool.input.started":
        this.handleToolInputStarted(data);
        return;
      case "session.tool.input.ended":
        this.handleToolInputEnded(data);
        return;
      case "session.tool.called":
        this.handleToolCalled(data);
        return;
      case "session.tool.success":
        this.handleToolFinished(data, false);
        return;
      case "session.tool.failed":
        this.handleToolFinished(data, true);
        return;
      case "session.execution.succeeded":
        this.finish();
        return;
      case "session.execution.failed":
        this.finish(describeError(data.error));
        return;
      case "session.execution.interrupted":
      case "session.idle":
        this.finish();
        return;
      case "permission.asked":
        if (data.sessionID === this.id && typeof data.id === "string") {
          void this.replyToPermission(data.id);
        }
        return;
      default:
        return;
    }
  }

  private handleTextDelta(data: Record<string, unknown>): void {
    if (!this.inTurn || data.sessionID !== this.id || typeof data.delta !== "string") return;
    const key = textPartKey(data);
    this.textDeltas.set(key, (this.textDeltas.get(key) ?? "") + data.delta);
  }

  private handleTextEnded(data: Record<string, unknown>): void {
    if (!this.inTurn || data.sessionID !== this.id) return;
    const key = textPartKey(data);
    if (this.finishedTextParts.has(key)) return;
    this.finishedTextParts.add(key);
    const text = typeof data.text === "string" ? data.text : this.textDeltas.get(key) ?? "";
    this.textDeltas.delete(key);
    if (text) this.emitText(text);
  }

  private handleToolInputStarted(data: Record<string, unknown>): void {
    if (!this.inTurn || data.sessionID !== this.id || typeof data.id !== "string") return;
    if (typeof data.name === "string") this.toolNames.set(data.id, data.name);
  }

  private handleToolInputEnded(data: Record<string, unknown>): void {
    if (!this.inTurn || data.sessionID !== this.id || typeof data.id !== "string") return;
    if (this.activeTools.has(data.id)) return;
    this.startTool(data.id, this.toolNames.get(data.id) ?? "tool", parseToolInput(data.text));
  }

  private handleToolCalled(data: Record<string, unknown>): void {
    if (!this.inTurn || data.sessionID !== this.id || typeof data.id !== "string") return;
    if (this.activeTools.has(data.id)) return;
    this.startTool(data.id, this.toolNames.get(data.id) ?? "tool", data.input);
  }

  private handleToolFinished(data: Record<string, unknown>, isError: boolean): void {
    if (!this.inTurn || data.sessionID !== this.id || typeof data.id !== "string") return;
    if (this.finishedTools.has(data.id)) return;
    const toolName = this.toolNames.get(data.id) ?? "tool";
    if (!this.activeTools.has(data.id)) this.startTool(data.id, toolName, undefined);
    this.finishedTools.add(data.id);
    this.activeTools.delete(data.id);
    const output = toolContentText(data.content);
    const error = isError ? errorMessage(data.error) : undefined;
    const exitCode = exitCodeOf(data.metadata);
    this.emit({
      type: "tool_end",
      toolName,
      toolCallId: data.id,
      isError,
      ...(output !== undefined ? { output } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
  }

  private startTool(toolCallId: string, toolName: string, input: unknown): void {
    this.activeTools.add(toolCallId);
    this.toolNames.set(toolCallId, toolName);
    this.emit({
      type: "tool_start",
      toolName,
      toolCallId,
      ...(input !== undefined ? { input } : {}),
    });
  }

  private async prompt(text: string): Promise<void> {
    if (this.closed) throw new Error("OpenCode session is closed");
    if (this.inTurn) throw new Error("OpenCode session is already running");
    this.inTurn = true;
    this.finishedTextParts.clear();
    this.finishedTools.clear();
    this.activeTools.clear();
    this.toolNames.clear();
    this.textDeltas.clear();
    let response: Response;
    try {
      response = await this.options.fetchImpl.call(
        globalThis,
        apiUrl(this.options.serverUrl, `/session/${encodeURIComponent(this.id)}/prompt`),
        {
          method: "POST",
          headers: this.headersWith({ "content-type": "application/json" }),
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(this.options.requestTimeoutMs),
        },
      );
    } catch (error: unknown) {
      this.finish(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!response.ok) {
      this.finish(`OpenCode prompt failed: HTTP ${response.status} ${await response.text()}`.trim());
      return;
    }
    const accepted: unknown = await response.json().catch(() => null);
    const inbox = isRecord(accepted) && isRecord(accepted.data) ? accepted.data : accepted;
    if (!isRecord(inbox) || inbox.sessionID !== this.id || inbox.type !== "user") {
      this.finish("OpenCode prompt failed: unexpected response");
    }
    // V2 accepts the prompt immediately. The turn completes through
    // session.execution.* events on the SSE stream.
  }

  private async abort(): Promise<void> {
    this.inTurn = false;
    const response = await this.options.fetchImpl.call(
      globalThis,
      apiUrl(this.options.serverUrl, `/session/${encodeURIComponent(this.id)}/interrupt?resume=false`),
      { method: "POST", headers: this.headersWith(), signal: AbortSignal.timeout(this.options.requestTimeoutMs) },
    );
    if (!response.ok) throw new Error(`OpenCode could not interrupt session ${this.id}: HTTP ${response.status}`);
  }

  private async replyToPermission(permissionID: string): Promise<void> {
    const body = { decision: this.options.permissionMode === "allow" ? "once" : "reject" };
    try {
      await this.options.fetchImpl.call(
        globalThis,
        apiUrl(this.options.serverUrl, `/session/${encodeURIComponent(this.id)}/permission/${encodeURIComponent(permissionID)}/reply`),
        {
          method: "POST",
          headers: this.headersWith({ "content-type": "application/json" }),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.options.requestTimeoutMs),
        },
      );
    } catch {
      // The engine treats an unanswered permission as denied; nothing to repair here.
    }
  }

  private emitText(text: string): void {
    this.emit({ type: "assistant_message", text });
  }

  private flushTextDeltas(): void {
    for (const [key, text] of this.textDeltas) {
      if (this.finishedTextParts.has(key) || !text) continue;
      this.finishedTextParts.add(key);
      this.emitText(text);
    }
    this.textDeltas.clear();
  }

  private finish(failure?: string): void {
    if (!this.inTurn) return;
    this.flushTextDeltas();
    this.inTurn = false;
    this.emit(failure ? { type: "failed", message: failure } : { type: "settled" });
  }

  private emit(event: HarnessEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function apiUrl(serverUrl: string, path: string): string {
  return `${serverUrl}/api${path}`;
}

function modelFromRef(ref: { provider: string; modelId: string }): OpenCodeModel {
  return { providerID: ref.provider, modelID: ref.modelId };
}

function apiModel(model: OpenCodeModel): { providerID: string; id: string } {
  return { providerID: model.providerID, id: model.modelID };
}

async function setSessionModel(
  serverUrl: string,
  fetchImpl: typeof fetch,
  sessionId: string,
  model: OpenCodeModel,
  timeoutMs: number,
  headers: Record<string, string>,
): Promise<void> {
  const response = await fetchImpl.call(
    globalThis,
    apiUrl(serverUrl, `/session/${encodeURIComponent(sessionId)}/model`),
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model: apiModel(model) }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!response.ok) {
    throw new Error(`OpenCode could not set model for session ${sessionId}: HTTP ${response.status} ${await response.text()}`.trim());
  }
}

interface OpenCodeSessionInfo extends Record<string, unknown> {
  id: string;
}

function sessionInfo(value: unknown): OpenCodeSessionInfo {
  const session = isRecord(value) && isRecord(value.data) ? value.data : value;
  if (!isRecord(session) || typeof session.id !== "string") {
    throw new Error("OpenCode did not return a session id");
  }
  return session as OpenCodeSessionInfo;
}

function sessionDirectory(session: OpenCodeSessionInfo): string | undefined {
  const directory = isRecord(session.location) ? session.location.directory : session.directory;
  return typeof directory === "string" ? directory : undefined;
}

function textPartKey(data: Record<string, unknown>): string {
  const assistantMessageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "assistant";
  const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
  return `${assistantMessageID}:${ordinal}`;
}

function parseToolInput(text: unknown): unknown {
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function describeError(error: unknown): string {
  return errorMessage(error) ?? "OpenCode session failed";
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (!isRecord(error)) return undefined;
  for (const key of ["message", "data"] as const) {
    const value = error[key];
    if (typeof value === "string") return value;
    if (isRecord(value) && typeof value.message === "string") return value.message;
  }
  return typeof error.name === "string" ? error.name : undefined;
}

function toolContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content.map((item) => {
    if (!isRecord(item)) return "";
    if (item.type === "text" && typeof item.text === "string") return item.text;
    if (item.type === "file") {
      if (typeof item.name === "string") return item.name;
      if (typeof item.uri === "string") return item.uri;
    }
    return "";
  }).filter(Boolean).join("\n");
  return text || undefined;
}

function exitCodeOf(metadata: unknown): number | undefined {
  if (!isRecord(metadata)) return undefined;
  const exit = metadata.exit;
  if (typeof exit === "number" && Number.isFinite(exit)) return exit;
  if (typeof exit === "string" && /^-?\d+$/.test(exit)) return Number(exit);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
