import type {
  StartSessionOptions,
  StepCodeTransport,
  StepCodeCommand,
  StepCodeEvent,
  StepCodeSessionHandle,
} from "../types.ts";

export interface FauxEventStep {
  type: "event";
  event: Omit<StepCodeEvent, "sessionId"> & { sessionId?: string };
  delayMs?: number;
}

export interface FauxFailureStep {
  type: "failure";
  message: string;
  delayMs?: number;
}

export type FauxCommandStep = FauxEventStep | FauxFailureStep;

export interface FauxStepCodeAdapterOptions {
  /** Initial per-command scripts. Commands without a script have a default implementation. */
  scripts?: Record<string, FauxCommandStep[]>;
  /** Replays this event when a listener subscribes to each new session. */
  initialEvents?: StepCodeEvent[];
  now?: () => Date;
  nextId?: () => string;
}

const defaultScripts: Record<string, FauxCommandStep[]> = {
  prompt: [
    { type: "event", event: { type: "agent_start", payload: {} } },
    { type: "event", event: { type: "message_end", payload: { role: "assistant", content: "Faux response" } } },
    { type: "event", event: { type: "agent_settled", payload: { failure: null } } },
  ],
  get_state: [
    { type: "event", event: { type: "session_state", payload: { state: "ready", isStreaming: false } } },
  ],
  new_session: [
    { type: "event", event: { type: "agent_settled", payload: { failure: null } } },
  ],
};

export class FauxStepCodeSession implements StepCodeSessionHandle {
  private readonly listeners = new Set<(event: StepCodeEvent) => void>();
  private readonly history: StepCodeEvent[] = [];
  private readonly timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    readonly id: string,
    private readonly options: StartSessionOptions,
    private readonly scripts: Record<string, FauxCommandStep[]>,
    private readonly now: () => Date,
  ) {}

  async send(command: StepCodeCommand): Promise<void> {
    this.assertOpen();
    const script = this.scripts[command.type];
    if (!script) {
      throw new Error(`No faux script for command: ${command.type}`);
    }
    for (const step of script) {
      if (this.closed) return;
      if (step.delayMs && step.delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.timers.delete(timer);
            resolve();
          }, step.delayMs);
          this.timers.set(timer, resolve);
        });
      }
      if (this.closed) return;
      if (step.type === "failure") throw new Error(step.message);
      this.emit({ ...step.event, sessionId: step.event.sessionId ?? this.id });
    }
  }

  subscribe(listener: (event: StepCodeEvent) => void): () => void {
    this.assertOpen();
    this.listeners.add(listener);
    for (const event of this.history) listener(event);
    return () => this.listeners.delete(listener);
  }

  /** Inject an event, e.g. to drive a backend orchestration test. */
  emit(event: Omit<StepCodeEvent, "sessionId"> & { sessionId?: string }): void {
    if (this.closed) throw new Error("Faux session is closed");
    const projected: StepCodeEvent = {
      ...event,
      sessionId: event.sessionId ?? this.id,
      timestamp: event.timestamp ?? this.now().toISOString(),
    };
    this.history.push(projected);
    for (const listener of [...this.listeners]) listener(projected);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const [timer, resolve] of this.timers) {
      clearTimeout(timer);
      resolve();
    }
    this.timers.clear();
    this.listeners.clear();
    this.closePromise = Promise.resolve();
    return this.closePromise;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Faux session is closed");
  }
}

export class FauxStepCodeAdapter implements StepCodeTransport {
  readonly name = "faux-stepcode";
  private readonly scripts: Record<string, FauxCommandStep[]>;
  private nextId: () => string;

  constructor(private readonly options: FauxStepCodeAdapterOptions = {}) {
    this.scripts = { ...defaultScripts, ...options.scripts };
    this.nextId = options.nextId ?? (() => `faux-session-${crypto.randomUUID()}`);
  }

  async startSession(options: StartSessionOptions): Promise<FauxStepCodeSession> {
    const session = new FauxStepCodeSession(this.nextId(), options, this.scripts, this.options.now ?? (() => new Date()));
    for (const event of this.options.initialEvents ?? []) {
      session.emit({ ...event, payload: { ...event.payload } });
    }
    return session;
  }

  setScript(command: string, steps: FauxCommandStep[]): void {
    this.scripts[command] = steps.map((step) =>
      step.type === "event"
        ? { ...step, event: { ...step.event, payload: { ...step.event.payload } } }
        : { ...step },
    );
  }

  async healthCheck(): Promise<{ ok: boolean; version?: string; message?: string }> {
    return { ok: true, version: "faux-1", message: "In-memory adapter; no model or subprocess" };
  }
}

export function createFauxStepCodeAdapter(options: FauxStepCodeAdapterOptions = {}): FauxStepCodeAdapter {
  return new FauxStepCodeAdapter(options);
}
