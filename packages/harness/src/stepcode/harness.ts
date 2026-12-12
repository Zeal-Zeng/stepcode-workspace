import type {
  HarnessAdapter,
  HarnessApprovalMethod,
  HarnessEvent,
  HarnessHealth,
  HarnessInput,
  HarnessSessionHandle,
  StartSessionOptions,
  StepCodeEvent,
  StepCodeSessionHandle,
  StepCodeTransport,
} from "../types.ts";
import { createRpcStepCodeAdapter, type RpcStepCodeAdapterOptions } from "./rpc.ts";

/** Translate one raw StepCode RPC event into a normalized harness event. */
export function normalizeStepCodeEvent(event: StepCodeEvent): HarnessEvent | null {
  switch (event.type) {
    case "message_end": {
      const message = event.payload.message;
      if (typeof message !== "object" || message === null) return null;
      if (!("role" in message) || message.role !== "assistant") return null;
      return { type: "assistant_message", text: messageText(message) };
    }
    case "tool_execution_start":
    case "tool_execution_end": {
      const name = typeof event.payload.toolName === "string" && event.payload.toolName
        ? event.payload.toolName
        : "tool";
      const toolCallId = typeof event.payload.toolCallId === "string" ? event.payload.toolCallId : undefined;
      if (event.type === "tool_execution_end") {
        const result = event.payload.result;
        const output = toolResultText(result);
        const exitCode = toolExitCode(result);
        const error = event.payload.isError === true ? toolResultError(result) ?? undefined : undefined;
        return {
          type: "tool_end",
          toolName: name,
          isError: event.payload.isError === true,
          ...(toolCallId ? { toolCallId } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(error ? { error } : {}),
        };
      }
      return {
        type: "tool_start",
        toolName: name,
        ...(toolCallId ? { toolCallId } : {}),
        ...(event.payload.args !== undefined ? { input: event.payload.args } : {}),
      };
    }
    case "extension_ui_request": {
      const method = event.payload.method;
      const requestId = event.payload.id;
      if (!isApprovalMethod(method) || typeof requestId !== "string" || !requestId) return null;
      const {
        id: _id,
        method: _method,
        title: _title,
        message: _message,
        options: _options,
        prefill: _prefill,
        placeholder: _placeholder,
        timeout: _timeout,
        ...details
      } = event.payload;
      const timeoutMs = typeof event.payload.timeout === "number" && Number.isFinite(event.payload.timeout)
        ? Math.max(0, event.payload.timeout)
        : undefined;
      return {
        type: "approval_requested",
        requestId,
        method,
        ...(typeof event.payload.title === "string" ? { title: event.payload.title } : {}),
        ...(typeof event.payload.message === "string" ? { message: event.payload.message } : {}),
        ...(Array.isArray(event.payload.options)
          ? { options: event.payload.options.filter((option): option is string => typeof option === "string") }
          : {}),
        ...(typeof event.payload.prefill === "string" ? { prefill: event.payload.prefill } : {}),
        ...(typeof event.payload.placeholder === "string" ? { placeholder: event.payload.placeholder } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        details,
      };
    }
    case "extension_ui_timeout": {
      const requestId = event.payload.id;
      return typeof requestId === "string" && requestId
        ? { type: "approval_expired", requestId }
        : null;
    }
    case "agent_settled":
      return { type: "settled" };
    case "session_failed":
      return { type: "failed", message: JSON.stringify(event.payload) };
    default:
      return null;
  }
}

/** Expose a raw StepCode RPC session through the engine-independent handle. */
export class StepCodeHarnessSession implements HarnessSessionHandle {
  constructor(private readonly session: StepCodeSessionHandle) {}

  get id(): string {
    return this.session.id;
  }

  send(input: HarnessInput): Promise<void> {
    switch (input.type) {
      case "prompt":
        return this.session.send({ type: "prompt", message: input.text });
      case "abort":
        return this.session.send({ type: "abort" });
      case "set_model":
        return this.session.send({ type: "set_model", provider: input.provider, modelId: input.modelId });
      case "approval_response":
        return this.session.send({
          type: "extension_ui_response",
          id: input.requestId,
          ...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
          ...(input.value !== undefined ? { value: input.value } : {}),
          ...(input.cancelled !== undefined ? { cancelled: input.cancelled } : {}),
        });
    }
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    return this.session.subscribe((event) => {
      const normalized = normalizeStepCodeEvent(event);
      if (normalized) listener(normalized);
    });
  }

  close(): Promise<void> {
    return this.session.close();
  }
}

export class StepCodeHarnessAdapter implements HarnessAdapter {
  readonly id = "stepcode";
  readonly name = "stepcode-rpc";

  constructor(private readonly transport: StepCodeTransport) {}

  async startSession(options: StartSessionOptions): Promise<HarnessSessionHandle> {
    return new StepCodeHarnessSession(await this.transport.startSession(options));
  }

  healthCheck(): Promise<HarnessHealth> {
    return this.transport.healthCheck();
  }
}

export function createStepCodeHarness(options: RpcStepCodeAdapterOptions = {}): StepCodeHarnessAdapter {
  return new StepCodeHarnessAdapter(createRpcStepCodeAdapter(options));
}

function isApprovalMethod(value: unknown): value is HarnessApprovalMethod {
  return value === "confirm" || value === "select" || value === "input" || value === "editor";
}

function messageText(message: object): string {
  if (!("content" in message)) return "";
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: unknown) => {
    if (typeof block !== "object" || block === null) return "";
    if (!("type" in block) || block.type !== "text") return "";
    if (!("text" in block) || typeof block.text !== "string") return "";
    return block.text;
  }).join("\n");
}

function toolResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (typeof result !== "object" || result === null) return undefined;
  const content = "content" in result ? result.content : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.map((block: unknown) => {
    if (typeof block !== "object" || block === null || !("text" in block) || typeof block.text !== "string") return "";
    return block.text;
  }).filter(Boolean).join("\n");
}

function toolExitCode(result: unknown): number | undefined {
  if (typeof result !== "object" || result === null || !("details" in result)) return undefined;
  const details = result.details;
  if (typeof details !== "object" || details === null || !("exitCode" in details)) return undefined;
  const exitCode = details.exitCode;
  if (typeof exitCode === "number" && Number.isFinite(exitCode)) return exitCode;
  if (typeof exitCode === "string" && /^-?\d+$/.test(exitCode)) return Number(exitCode);
  return undefined;
}

function toolResultError(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("error" in result)) return undefined;
  const error = result.error;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message;
  return undefined;
}
