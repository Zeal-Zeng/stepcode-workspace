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

export interface StepCodeAdapter {
  readonly name: string;
  startSession(options: StartSessionOptions): Promise<StepCodeSessionHandle>;
  healthCheck(): Promise<{ ok: boolean; version?: string; message?: string }>;
}
