import { spawn, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { encodeJsonl, JsonlDecoder } from "./jsonl.ts";
import type {
  StartSessionOptions,
  StepCodeTransport,
  StepCodeCommand,
  StepCodeEvent,
  StepCodeSessionHandle,
} from "../types.ts";

export type RpcErrorCode = "protocol" | "timeout" | "process_exit" | "command_failed" | "closed";

export class StepCodeRpcError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
    readonly commandId?: string,
  ) {
    super(message);
    this.name = "StepCodeRpcError";
  }
}

/** Small process surface so tests can supply an in-memory child process. */
export interface RpcChildProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable;
  readonly pid?: number;
  once(event: string, listener: (...args: any[]) => void): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type RpcSpawn = (command: string, args: string[], options: SpawnOptions) => RpcChildProcess;

export interface RpcStepCodeAdapterOptions {
  executable?: string;
  commandTimeoutMs?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  eventHistorySize?: number;
  /** Dialog requests without an engine timeout are rejected after this delay. */
  extensionUiTimeoutMs?: number;
  spawn?: RpcSpawn;
  now?: () => Date;
}

interface PendingRequest {
  command: StepCodeCommand;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingExtensionUi {
  method: string;
  timer: ReturnType<typeof setTimeout>;
}

const EXTENSION_UI_DIALOGS = new Set(["confirm", "select", "input", "editor"]);

export function buildRpcArgs(options: StartSessionOptions): string[] {
  const args = ["--mode", "rpc", "--include-live-events", "--cwd", options.cwd];
  const model = options.modelRef?.modelId ?? options.model;
  if (options.modelRef?.provider) args.push("--provider", options.modelRef.provider);
  if (model) args.push("--model", model);
  args.push(...(options.args ?? []));
  return args;
}

export function serializeRpcCommand(command: StepCodeCommand, id = command.id): string {
  const serializable = id === undefined ? command : { ...command, id };
  return encodeJsonl(serializable);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RpcStepCodeSession implements StepCodeSessionHandle {
  private readonly listeners = new Set<(event: StepCodeEvent) => void>();
  private readonly history: StepCodeEvent[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pendingExtensionUi = new Map<string, PendingExtensionUi>();
  private readonly decoder: JsonlDecoder;
  private requestCounter = 0;
  private closing = false;
  private closed = false;
  private exited = false;
  private closePromise: Promise<void> | undefined;
  private stderrTail = "";

  constructor(
    readonly id: string,
    private readonly child: RpcChildProcess,
    private readonly config: Required<Pick<RpcStepCodeAdapterOptions, "commandTimeoutMs" | "shutdownTimeoutMs" | "eventHistorySize" | "extensionUiTimeoutMs">> & { now: () => Date },
  ) {
    this.decoder = new JsonlDecoder((record) => this.handleRecord(record));
    this.child.stdout.on("data", (chunk: string | Uint8Array) => {
      try {
        this.decoder.push(chunk);
      } catch (error) {
        this.failProtocol(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.child.stdout.on("end", () => {
      try {
        this.decoder.finish();
      } catch (error) {
        this.failProtocol(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (!this.closed && !this.closing) {
        this.emit({ type: "session_failed", payload: { reason: "stdout_closed" } });
        this.failAll(new StepCodeRpcError("process_exit", "StepCode stdout closed"));
        void this.terminate();
      }
    });
    this.child.stderr?.on("data", (chunk: string | Uint8Array) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4096);
    });
    this.child.once("error", (error: Error) => {
      this.emit({ type: "session_failed", payload: { reason: "process_error", error: error.message } });
      this.failAll(new StepCodeRpcError("process_exit", `StepCode process error: ${error.message}`));
      void this.terminate();
    });
    this.child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.exited = true;
      const error = new StepCodeRpcError("process_exit", `StepCode exited (code=${code}, signal=${signal})${this.stderrTail ? `: ${this.stderrTail}` : ""}`);
      if (!this.closed) this.emit({ type: "session_failed", payload: { reason: "process_exit", code, signal } });
      this.failAll(error);
      this.finishClose();
    });
  }

  async send(command: StepCodeCommand): Promise<void> {
    if (this.closing || this.closed) throw new StepCodeRpcError("closed", "RPC session is closed");
    if (command.type === "extension_ui_response") {
      this.sendExtensionUiResponse(command);
      return;
    }
    const id = command.id ?? `rpc-${++this.requestCounter}`;
    if (typeof id !== "string" || id.length === 0) throw new StepCodeRpcError("protocol", "Command id must be a non-empty string");
    if (this.pending.has(id)) throw new StepCodeRpcError("protocol", `Duplicate pending request id: ${id}`, id);
    let line: string;
    try {
      line = serializeRpcCommand(command, id);
    } catch (error) {
      throw new StepCodeRpcError("protocol", errorMessage(error), id);
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new StepCodeRpcError("timeout", `RPC command timed out after ${this.config.commandTimeoutMs}ms`, id));
      }, this.config.commandTimeoutMs);
      this.pending.set(id, { command, resolve, reject, timer });
      try {
        this.child.stdin.write(line, (error?: Error | null) => {
          if (error) this.rejectPending(id, new StepCodeRpcError("process_exit", `stdin write failed: ${error.message}`, id));
        });
      } catch (error) {
        this.rejectPending(id, new StepCodeRpcError("process_exit", errorMessage(error), id));
      }
    });
  }

  subscribe(listener: (event: StepCodeEvent) => void): () => void {
    this.listeners.add(listener);
    for (const event of this.history) listener(event);
    return () => this.listeners.delete(listener);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.failAll(new StepCodeRpcError("closed", "RPC session closed"));
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    if (this.exited || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      await this.terminate();
      return;
    }
    // Best-effort abort allows owned model/tool work to stop before stdin closes.
    const abortId = `close-${++this.requestCounter}`;
    const abortTimeout = Math.min(this.config.commandTimeoutMs, this.config.shutdownTimeoutMs);
    try {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, abortTimeout);
        this.pending.set(abortId, { command: { type: "abort" }, resolve, reject: () => resolve(), timer });
        this.child.stdin.write(serializeRpcCommand({ type: "abort" }, abortId));
      });
    } catch {
      // Cleanup below still terminates the process.
    } finally {
      this.rejectPending(abortId, new StepCodeRpcError("closed", "RPC session closed", abortId));
    }
    await this.terminate();
  }

  private handleRecord(record: unknown): void {
    if (typeof record !== "object" || record === null || Array.isArray(record) || typeof (record as { type?: unknown }).type !== "string") {
      this.failProtocol(new StepCodeRpcError("protocol", "RPC record must be an object with a string type"));
      return;
    }
    const frame = record as Record<string, unknown>;
    if (frame.type === "extension_ui_request") this.handleExtensionUiRequest(frame);
    if (frame.type === "response") {
      const id = frame.id;
      if (typeof id !== "string" || !this.pending.has(id)) {
        this.failProtocol(new StepCodeRpcError("protocol", `Response has unknown request id: ${String(id)}`));
        return;
      }
      if (frame.success !== true) {
        this.rejectPending(id, new StepCodeRpcError("command_failed", typeof frame.error === "string" ? frame.error : `RPC command failed: ${String(frame.command)}`, id));
        return;
      }
      this.resolvePending(id);
      return;
    }
    const { type, payload, sessionId, runId, timestamp, ...rest } = frame;
    this.emit({
      type: type as string,
      ...(typeof sessionId === "string" ? { sessionId } : {}),
      ...(typeof runId === "string" ? { runId } : {}),
      ...(typeof timestamp === "string" ? { timestamp } : {}),
      payload: typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? { ...payload as Record<string, unknown>, ...rest }
        : { ...rest, data: payload },
    });
  }

  private handleExtensionUiRequest(frame: Record<string, unknown>): void {
    const id = frame.id;
    const method = frame.method;
    if (typeof id !== "string" || !id || typeof method !== "string") {
      this.failProtocol(new StepCodeRpcError("protocol", "Extension UI request requires string id and method fields"));
      return;
    }
    if (!EXTENSION_UI_DIALOGS.has(method) || this.pendingExtensionUi.has(id)) return;
    const timeoutMs = typeof frame.timeout === "number" && Number.isFinite(frame.timeout)
      ? Math.max(0, frame.timeout)
      : this.config.extensionUiTimeoutMs;
    const timer = setTimeout(() => this.expireExtensionUi(id), timeoutMs);
    this.pendingExtensionUi.set(id, { method, timer });
  }

  private sendExtensionUiResponse(command: StepCodeCommand): void {
    const id = command.id;
    if (typeof id !== "string" || !id) throw new StepCodeRpcError("protocol", "Extension UI response requires a non-empty id");
    const pending = this.pendingExtensionUi.get(id);
    // Late answers are harmless after the engine or host timeout has settled the dialog.
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingExtensionUi.delete(id);
    this.writeExtensionUiResponse(command);
  }

  private expireExtensionUi(id: string): void {
    const pending = this.pendingExtensionUi.get(id);
    if (!pending) return;
    this.pendingExtensionUi.delete(id);
    try {
      this.writeExtensionUiResponse({ type: "extension_ui_response", id, cancelled: true });
    } catch (error) {
      this.failProtocol(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.emit({ type: "extension_ui_timeout", payload: { id, method: pending.method } });
  }

  private writeExtensionUiResponse(command: StepCodeCommand): void {
    const line = serializeRpcCommand(command);
    this.child.stdin.write(line, (error?: Error | null) => {
      if (error) this.failProtocol(new StepCodeRpcError("process_exit", `stdin write failed: ${error.message}`));
    });
  }

  private clearExtensionUi(): void {
    for (const pending of this.pendingExtensionUi.values()) clearTimeout(pending.timer);
    this.pendingExtensionUi.clear();
  }

  private emit(event: StepCodeEvent): void {
    const projected = { ...event, sessionId: event.sessionId ?? this.id, timestamp: event.timestamp ?? this.config.now().toISOString() };
    this.history.push(projected);
    if (this.history.length > this.config.eventHistorySize) this.history.splice(0, this.history.length - this.config.eventHistorySize);
    for (const listener of [...this.listeners]) {
      try {
        listener(projected);
      } catch {
        // A subscriber must not corrupt the protocol reader or other subscribers.
      }
    }
  }

  private failProtocol(error: Error): void {
    this.emit({ type: "session_failed", payload: { reason: "protocol_error", error: error.message } });
    this.failAll(error instanceof StepCodeRpcError ? error : new StepCodeRpcError("protocol", errorMessage(error)));
    void this.terminate();
  }

  private resolvePending(id: string): void {
    const request = this.pending.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    this.pending.delete(id);
    request.resolve();
  }

  private rejectPending(id: string, error: Error): void {
    const request = this.pending.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    this.pending.delete(id);
    request.reject(error);
  }

  private failAll(error: Error): void {
    for (const id of [...this.pending.keys()]) this.rejectPending(id, error);
    this.clearExtensionUi();
  }

  private terminate(): Promise<void> {
    if (!this.terminatePromise) this.terminatePromise = this.terminateInternal();
    return this.terminatePromise;
  }

  private terminatePromise: Promise<void> | undefined;

  private async terminateInternal(): Promise<void> {
    this.child.stdin.end();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr?.destroy();
    if (this.exited) {
      this.finishClose();
      return;
    }
    let exited = false;
    const onExit = () => { exited = true; };
    this.child.once("exit", onExit);
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.child.off("exit", onExit);
        this.finishClose();
        resolve();
      };
      const timer = setTimeout(() => {
        if (!exited) {
          this.child.kill("SIGKILL");
          this.child.off("exit", onExit);
          this.finishClose();
          resolve();
        }
      }, this.config.shutdownTimeoutMs);
      this.child.once("exit", done);
      this.child.kill("SIGTERM");
    });
  }

  private finishClose(): void {
    this.closed = true;
    this.clearExtensionUi();
    this.listeners.clear();
  }
}

export class RpcStepCodeAdapter implements StepCodeTransport {
  readonly name = "rpc-stepcode";
  private readonly config: RpcStepCodeAdapterOptions;
  private readonly spawn: RpcSpawn;
  private requestCounter = 0;

  constructor(options: RpcStepCodeAdapterOptions = {}) {
    this.config = {
      commandTimeoutMs: options.commandTimeoutMs ?? 30_000,
      startupTimeoutMs: options.startupTimeoutMs ?? 10_000,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? 2_000,
      eventHistorySize: options.eventHistorySize ?? 1_000,
      extensionUiTimeoutMs: options.extensionUiTimeoutMs ?? 300_000,
      now: options.now ?? (() => new Date()),
      executable: options.executable ?? "step",
    };
    this.spawn = options.spawn ?? ((command, args, spawnOptions) =>
      spawn(command, args, spawnOptions as SpawnOptions & { stdio: ["pipe", "pipe", "pipe"] }) as RpcChildProcess);
  }

  async startSession(options: StartSessionOptions): Promise<RpcStepCodeSession> {
    const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
    if (options.role === "child") {
      Object.assign(env, {
        STEPCODE_SUBAGENT_CHILD: "1",
        STEP_DISABLE_WORKFLOW: "1",
        STEP_DISABLE_CRON: "1",
        STEP_DISABLE_GOAL: "1",
      });
    }
    const child = this.spawn(this.config.executable!, buildRpcArgs(options), {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      await waitForSpawn(child, this.config.startupTimeoutMs!);
    } catch (error) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr?.destroy();
      child.kill("SIGKILL");
      throw error;
    }
    return new RpcStepCodeSession(`rpc-session-${++this.requestCounter}`, child, this.config as Required<Pick<RpcStepCodeAdapterOptions, "commandTimeoutMs" | "shutdownTimeoutMs" | "eventHistorySize" | "extensionUiTimeoutMs">> & { now: () => Date });
  }

  async healthCheck(): Promise<{ ok: boolean; version?: string; message?: string }> {
    let child: RpcChildProcess | undefined;
    try {
      child = this.spawn(this.config.executable!, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
      const result = await new Promise<{ ok: boolean; version?: string; message?: string }>((resolve) => {
        let stdout = "";
        const timer = setTimeout(() => resolve({ ok: false, message: "StepCode version check timed out" }), this.config.startupTimeoutMs);
        child!.stdout.on("data", (chunk: string | Uint8Array) => { stdout += chunk.toString(); });
        child!.once("error", (error: Error) => { clearTimeout(timer); resolve({ ok: false, message: error.message }); });
        child!.once("exit", (code: number | null) => {
          clearTimeout(timer);
          const version = stdout.trim();
          resolve(code === 0 ? { ok: true, ...(version ? { version } : {}) } : { ok: false, message: `StepCode exited with code ${code}` });
        });
      });
      return result;
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    } finally {
      child?.kill("SIGKILL");
      child?.stdout.destroy();
      child?.stderr?.destroy();
    }
  }
}

export function createRpcStepCodeAdapter(options: RpcStepCodeAdapterOptions = {}): RpcStepCodeAdapter {
  return new RpcStepCodeAdapter(options);
}

function waitForSpawn(child: RpcChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { cleanup(); reject(new StepCodeRpcError("process_exit", `Unable to spawn StepCode: ${error.message}`)); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new StepCodeRpcError("process_exit", `StepCode exited before startup (code=${code}, signal=${signal})`));
    };
    const onSpawn = () => { cleanup(); resolve(); };
    const timer = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(new StepCodeRpcError("timeout", `StepCode startup timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.off("error", onError);
      child.off("exit", onExit);
      child.off("spawn", onSpawn);
    };
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("spawn", onSpawn);
  });
}
