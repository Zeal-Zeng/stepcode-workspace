import type { HarnessId } from "@step-workspace/contracts";

export interface StartSessionOptions {
  workspaceId: string;
  taskId: string | null;
  role: "main" | "child";
  cwd: string;
  /** Engine-native model identifier, e.g. `step-3.7-flash` (StepCode `--model`). */
  model?: string;
  /** Provider-qualified model selection; preferred over `model` when both are set. */
  modelRef?: { provider: string; modelId: string };
  /** Attach to an existing engine-native session instead of creating a new one. */
  resumeSessionId?: string;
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
export type HarnessApprovalMethod = "confirm" | "select" | "input" | "editor";

export type HarnessEvent =
  | { type: "assistant_message"; text: string }
  | { type: "tool_start"; toolName: string; toolCallId?: string; input?: unknown }
  | { type: "tool_end"; toolName: string; isError: boolean; toolCallId?: string; output?: string; error?: string; exitCode?: number }
  | {
      type: "approval_requested";
      requestId: string;
      method: HarnessApprovalMethod;
      title?: string;
      message?: string;
      options?: string[];
      prefill?: string;
      placeholder?: string;
      timeoutMs?: number;
      details: Record<string, unknown>;
    }
  | { type: "approval_expired"; requestId: string }
  | { type: "settled" }
  | { type: "failed"; message: string };

export type HarnessInput =
  | { type: "prompt"; text: string }
  | { type: "abort" }
  /** Switch model on a live session; applies to subsequent turns. */
  | { type: "set_model"; provider: string; modelId: string }
  /** Answer an engine dialog. The adapter cancels dialogs that remain unanswered at timeout. */
  | { type: "approval_response"; requestId: string; confirmed?: boolean; value?: unknown; cancelled?: boolean };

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
