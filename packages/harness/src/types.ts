import type { HarnessId } from "@step-workspace/contracts";

export interface StartSessionOptions {
  workspaceId: string;
  taskId: string | null;
  role: "main" | "child";
  cwd: string;
  model?: string;
  thinkingLevel?: string;
  env?: Record<string, string>;
  args?: string[];
}

export interface HarnessHealth {
  ok: boolean;
  version?: string;
  message?: string;
}

/**
 * Engine-independent session events. Workspace runtimes consume only these;
 * no runtime may depend on a specific engine's wire protocol.
 */
export type HarnessEvent =
  | { type: "assistant_message"; text: string }
  | { type: "tool_start"; toolName: string }
  | { type: "tool_end"; toolName: string; isError: boolean }
  | { type: "settled" }
  | { type: "failed"; message: string };

export type HarnessInput =
  | { type: "prompt"; text: string }
  | { type: "abort" };

export interface HarnessSessionHandle {
  readonly id: string;
  send(input: HarnessInput): Promise<void>;
  subscribe(listener: (event: HarnessEvent) => void): () => void;
  close(): Promise<void>;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  startSession(options: StartSessionOptions): Promise<HarnessSessionHandle>;
  healthCheck(): Promise<HarnessHealth>;
}

/**
 * Raw StepCode RPC surface. Only `stepcode/` implementations and their tests
 * use these types; everything above the adapter speaks `HarnessEvent`.
 */
export interface StepCodeEvent {
  type: string;
  sessionId?: string;
  runId?: string;
  timestamp?: string;
  payload: Record<string, unknown>;
}

export interface StepCodeCommand {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface StepCodeSessionHandle {
  id: string;
  send(command: StepCodeCommand): Promise<void>;
  subscribe(listener: (event: StepCodeEvent) => void): () => void;
  close(): Promise<void>;
}

export interface StepCodeTransport {
  readonly name: string;
  startSession(options: StartSessionOptions): Promise<StepCodeSessionHandle>;
  healthCheck(): Promise<HarnessHealth>;
}
