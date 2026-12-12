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
   * How tool permission requests are answered. `allow` matches StepCode's
   * non-interactive behaviour: the agent runs tools inside the workspace root.
   */
  permissionMode?: OpenCodePermissionMode;
  /** Timeout for control calls (create/abort/permission/health). */
  requestTimeoutMs?: number;
  /** Test seam; defaults to the global fetch. */
  fetch?: typeof fetch;
}

const DEFAULT_SERVER_URL = "http://127.0.0.1:4096";

/**
 * Runs sessions on an `opencode serve` instance over its HTTP API plus the
 * `/event` SSE stream. No SDK dependency, no CLI subprocess per turn.
 */
export class OpenCodeAdapter implements HarnessAdapter {
  readonly id = "opencode";
  readonly name = "opencode-server";
  private readonly serverUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly permissionMode: OpenCodePermissionMode;
  private readonly model: { providerID: string; modelID: string } | undefined;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.serverUrl = (options.serverUrl ?? DEFAULT_SERVER_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.permissionMode = options.permissionMode ?? "allow";
    this.model = options.model;
  }

  async startSession(options: StartSessionOptions): Promise<HarnessSessionHandle> {
    const response = await this.fetchImpl.call(
      globalThis,
      `${this.serverUrl}/session?directory=${encodeURIComponent(options.cwd)}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: options.taskId ?? options.role }), signal: AbortSignal.timeout(this.requestTimeoutMs) },
    );
    if (!response.ok) {
      throw new Error(`OpenCode could not create a session: HTTP ${response.status} ${await response.text()}`.trim());
    }
    const created: unknown = await response.json();
    if (typeof created !== "object" || created === null || !("id" in created) || typeof created.id !== "string") {
      throw new Error("OpenCode did not return a session id");
    }
    const model = options.modelRef
      ? { providerID: options.modelRef.provider, modelID: options.modelRef.modelId }
      : this.model;
    const session = new OpenCodeSession({
      sessionId: created.id,
      cwd: options.cwd,
      serverUrl: this.serverUrl,
      fetchImpl: this.fetchImpl,
      requestTimeoutMs: this.requestTimeoutMs,
      permissionMode: this.permissionMode,
      ...(model ? { model } : {}),
    });
    session.openStream();
    return session;
  }

  async healthCheck(): Promise<HarnessHealth> {
    try {
      const response = await this.fetchImpl.call(globalThis, `${this.serverUrl}/config`, {
        headers: { accept: "application/json" },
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
  cwd: string;
  serverUrl: string;
  fetchImpl: typeof fetch;
  requestTimeoutMs: number;
  permissionMode: OpenCodePermissionMode;
  model?: { providerID: string; modelID: string };
}

class OpenCodeSession implements HarnessSessionHandle {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly options: OpenCodeSessionOptions;
  private readonly finishedParts = new Set<string>();
  private readonly activeTools = new Set<string>();
  private stream: AbortController | undefined;
  private lastText = "";
  private inTurn = false;
  private closed = false;

  constructor(options: OpenCodeSessionOptions) {
    this.options = options;
  }

  get id(): string {
    return this.options.sessionId;
  }

  send(input: HarnessInput): Promise<void> {
    switch (input.type) {
      case "abort":
        return this.abort();
      case "set_model":
        // Sent per prompt (`body.model`), so switching takes effect on the next turn.
        this.options.model = { providerID: input.provider, modelID: input.modelId };
        return Promise.resolve();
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
      `${this.options.serverUrl}/event?directory=${encodeURIComponent(this.options.cwd)}`,
      { headers: { accept: "text/event-stream" }, signal },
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
    if (typeof raw !== "object" || raw === null || !("type" in raw) || typeof raw.type !== "string") return;
    // `/event` streams bare events; `/global/event` wraps them as { directory, payload }.
    const event = "payload" in raw && typeof raw.payload === "object" && raw.payload !== null && "type" in raw.payload
      ? raw.payload
      : raw;
    const properties = "properties" in event && typeof event.properties === "object" && event.properties !== null
      ? event.properties
      : {};

    switch (event.type) {
      case "message.part.updated": {
        if (!("part" in properties) || typeof properties.part !== "object" || properties.part === null) return;
        this.handlePart(properties.part);
        return;
      }
      case "message.updated": {
        if (!("info" in properties) || typeof properties.info !== "object" || properties.info === null) return;
        const info = properties.info;
        if (!("sessionID" in info) || info.sessionID !== this.id) return;
        if (!("role" in info) || info.role !== "assistant") return;
        if ("error" in info && info.error) this.finish(describeError(info.error));
        return;
      }
      case "session.error": {
        if ("sessionID" in properties && typeof properties.sessionID === "string" && properties.sessionID !== this.id) return;
        this.finish(describeError("error" in properties ? properties.error : undefined));
        return;
      }
      case "permission.updated": {
        if (!("sessionID" in properties) || properties.sessionID !== this.id) return;
        if (!("id" in properties) || typeof properties.id !== "string") return;
        void this.replyToPermission(properties.id);
        return;
      }
      default:
        return;
    }
  }

  private handlePart(part: object): void {
    if (!("sessionID" in part) || part.sessionID !== this.id) return;
    if (!("type" in part)) return;
    if (part.type === "text") {
      if (!("id" in part) || typeof part.id !== "string" || this.finishedParts.has(part.id)) return;
      if (!("text" in part) || typeof part.text !== "string" || !part.text) return;
      const finished = "time" in part && typeof part.time === "object" && part.time !== null && "end" in part.time;
      if (!finished) return;
      this.finishedParts.add(part.id);
      this.emitText(part.text);
      return;
    }
    if (part.type !== "tool") return;
    if (!("callID" in part) || typeof part.callID !== "string" || !part.callID) return;
    const toolName = "tool" in part && typeof part.tool === "string" && part.tool ? part.tool : "tool";
    const status = "state" in part && typeof part.state === "object" && part.state !== null && "status" in part.state
      ? part.state.status
      : undefined;
    const state = "state" in part && typeof part.state === "object" && part.state !== null ? part.state : undefined;
    if (status === "pending" || status === "running") {
      if (this.activeTools.has(part.callID)) return;
      this.activeTools.add(part.callID);
      const input = state && "input" in state ? state.input : undefined;
      this.emit({ type: "tool_start", toolName, toolCallId: part.callID, ...(input !== undefined ? { input } : {}) });
      return;
    }
    if (status === "completed" || status === "error") {
      if (!this.activeTools.delete(part.callID)) return;
      const output = state && "content" in state ? toolContentText(state.content) : undefined;
      const error = status === "error" && state && "error" in state ? errorMessage(state.error) : undefined;
      const exitCode = state && "metadata" in state ? exitCodeOf(state.metadata) : undefined;
      this.emit({
        type: "tool_end",
        toolName,
        toolCallId: part.callID,
        isError: status === "error",
        ...(output !== undefined ? { output } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
    }
  }

  private async prompt(text: string): Promise<void> {
    if (this.closed) throw new Error("OpenCode session is closed");
    this.inTurn = true;
    this.lastText = "";
    this.finishedParts.clear();
    this.activeTools.clear();
    const body: Record<string, unknown> = { parts: [{ type: "text", text }] };
    if (this.options.model) body.model = this.options.model;
    let response: Response;
    try {
      response = await this.options.fetchImpl.call(
        globalThis,
        `${this.options.serverUrl}/session/${this.id}/message?directory=${encodeURIComponent(this.options.cwd)}`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      );
    } catch (error: unknown) {
      this.finish(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!response.ok) {
      this.finish(`OpenCode prompt failed: HTTP ${response.status} ${await response.text()}`.trim());
      return;
    }
    const result: unknown = await response.json().catch(() => null);
    const finalText = textFromMessageResult(result);
    // Finished text parts already streamed during this turn; the response body
    // is only a fallback for engines that stream no text at all.
    if (finalText && !this.lastText) this.emitText(finalText);
    this.finish();
  }

  private async abort(): Promise<void> {
    this.inTurn = false;
    const response = await this.options.fetchImpl.call(
      globalThis,
      `${this.options.serverUrl}/session/${this.id}/abort?directory=${encodeURIComponent(this.options.cwd)}`,
      { method: "POST", signal: AbortSignal.timeout(this.options.requestTimeoutMs) },
    );
    if (!response.ok) throw new Error(`OpenCode could not abort session ${this.id}: HTTP ${response.status}`);
  }

  private async replyToPermission(permissionID: string): Promise<void> {
    const body = { response: this.options.permissionMode === "allow" ? "once" : "reject" };
    try {
      await this.options.fetchImpl.call(
        globalThis,
        `${this.options.serverUrl}/session/${this.id}/permissions/${encodeURIComponent(permissionID)}?directory=${encodeURIComponent(this.options.cwd)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.options.requestTimeoutMs),
        },
      );
    } catch {
      // The engine treats an unanswered permission as denied; nothing to repair here.
    }
  }

  private emitText(text: string): void {
    this.lastText = text;
    this.emit({ type: "assistant_message", text });
  }

  private finish(failure?: string): void {
    if (!this.inTurn) return;
    this.inTurn = false;
    this.emit(failure ? { type: "failed", message: failure } : { type: "settled" });
  }

  private emit(event: HarnessEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function textFromMessageResult(result: unknown): string {
  if (typeof result !== "object" || result === null || !("parts" in result) || !Array.isArray(result.parts)) return "";
  return result.parts
    .map((part: unknown) => {
      if (typeof part !== "object" || part === null) return "";
      if (!("type" in part) || part.type !== "text") return "";
      if (!("text" in part) || typeof part.text !== "string") return "";
      return part.text;
    })
    .join("\n")
    .trim();
}

function describeError(error: unknown): string {
  return errorMessage(error) ?? "OpenCode session failed";
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  for (const key of ["message", "data"] as const) {
    const value = record[key];
    if (typeof value === "string") return value;
    if (typeof value === "object" && value !== null && "message" in value && typeof value.message === "string") return value.message;
  }
  if ("name" in error && typeof error.name === "string") return error.name;
  return undefined;
}

function toolContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.map((item) => {
    if (typeof item !== "object" || item === null || !("text" in item) || typeof item.text !== "string") return "";
    return item.text;
  }).filter(Boolean).join("\n");
}

function exitCodeOf(metadata: unknown): number | undefined {
  if (typeof metadata !== "object" || metadata === null || !("exit" in metadata)) return undefined;
  const exit = metadata.exit;
  if (typeof exit === "number" && Number.isFinite(exit)) return exit;
  if (typeof exit === "string" && /^-?\d+$/.test(exit)) return Number(exit);
  return undefined;
}
