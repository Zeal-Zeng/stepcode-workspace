import type { CanvasMessage, ExternalSessionSummary } from "@step-workspace/contracts";
import { notFound } from "./errors.ts";
import { createId } from "./ids.ts";
import type { ImportedExternalSession, OpenCodeSessionStore } from "./external-sessions.ts";

export interface OpenCodeSessionStoreOptions {
  serverUrl: string;
  username?: string;
  password?: string;
  maxSessions?: number;
  maxMessages?: number;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
}

interface SessionInfo {
  id: string;
  title?: string;
  location?: { directory?: string };
  time: { created: number; updated: number };
}

interface SessionMessage {
  id: string;
  type: string;
  time?: { created?: number; completed?: number };
  text?: string;
  content?: Array<{
    type?: string;
    text?: string;
    id?: string;
    name?: string;
    state?: {
      status?: string;
      input?: unknown;
      content?: unknown;
      error?: unknown;
      metadata?: unknown;
    };
    time?: { created?: number; completed?: number };
  }>;
}

const DEFAULT_MAX_SESSIONS = 200;
const DEFAULT_MAX_MESSAGES = 400;

/** Reads OpenCode history through the V2 HTTP API instead of its private SQLite schema. */
export function createOpenCodeSessionStore(options: OpenCodeSessionStoreOptions): OpenCodeSessionStore {
  const serverUrl = options.serverUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const headers: Record<string, string> = options.password
    ? { authorization: `Basic ${Buffer.from(`${options.username ?? "opencode"}:${options.password}`).toString("base64")}` }
    : {};

  const requestJson = async (path: string, query: Record<string, string> = {}): Promise<unknown> => {
    const url = new URL(`${serverUrl}/api${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = await fetchImpl.call(globalThis, url, {
      headers: { ...headers, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`OpenCode API GET ${path} failed: HTTP ${response.status} ${await response.text()}`.trim());
    }
    return response.json() as Promise<unknown>;
  };

  const listSessionInfos = async (rootPath: string): Promise<SessionInfo[]> => {
    const sessions: SessionInfo[] = [];
    let cursor: string | undefined;
    do {
      const response = await requestJson("/session", cursor
        ? { cursor }
        : { directory: rootPath, archived: "false", limit: "100", order: "desc" });
      const page = asRecord(response);
      if (!Array.isArray(page.data)) throw new Error("OpenCode session list returned an invalid response");
      for (const item of page.data) {
        const session = asSessionInfo(item);
        if (session) sessions.push(session);
        if (sessions.length >= maxSessions) return sessions;
      }
      cursor = nextCursor(asRecord(page.cursor).next);
    } while (cursor);
    return sessions;
  };

  const readMessages = async (sessionId: string): Promise<SessionMessage[]> => {
    const messages: SessionMessage[] = [];
    let cursor: string | undefined;
    do {
      const response = await requestJson(`/session/${encodeURIComponent(sessionId)}/message`, cursor
        ? { cursor }
        : { limit: "100", order: "desc" });
      const page = asRecord(response);
      if (!Array.isArray(page.data)) throw new Error("OpenCode message list returned an invalid response");
      for (const item of page.data) {
        const message = asSessionMessage(item);
        if (message) messages.push(message);
        if (messages.length >= maxMessages) return messages;
      }
      cursor = nextCursor(asRecord(page.cursor).next);
    } while (cursor);
    return messages.reverse();
  };

  const readSessionInfo = async (sessionId: string): Promise<SessionInfo> => {
    const response = await requestJson(`/session/${encodeURIComponent(sessionId)}`);
    const session = asSessionInfo(asRecord(response).data);
    if (!session) throw new Error("OpenCode session response did not include a session id");
    return session;
  };

  return {
    async list(rootPath: string): Promise<ExternalSessionSummary[]> {
      const sessions = await listSessionInfos(rootPath);
      const result = new Array<ExternalSessionSummary>(sessions.length);
      let nextIndex = 0;
      const workers = Array.from({ length: Math.min(8, sessions.length) }, async () => {
        for (;;) {
          const index = nextIndex++;
          if (index >= sessions.length) return;
          const session = sessions[index]!;
          let messages: SessionMessage[] = [];
          try {
            messages = await readMessages(session.id);
          } catch {
            // A session can disappear between listing and reading its history.
          }
          const canvas = toCanvasMessages(messages);
          const firstUser = firstUserText(canvas);
          const title = cleanTitle(session.title, firstUser, `OpenCode ${session.id.slice(0, 8)}`);
          result[index] = {
            provider: "opencode",
            id: session.id,
            title,
            cwd: rootPath,
            createdAt: iso(session.time.created),
            updatedAt: iso(session.time.updated),
            messageCount: messages.length,
            preview: oneLine(firstUser || title).slice(0, 240),
          };
        }
      });
      await Promise.all(workers);
      return result;
    },

    async read(sessionId: string, rootPath: string): Promise<ImportedExternalSession> {
      const session = await readSessionInfo(sessionId);
      if (session.location?.directory !== rootPath) {
        throw notFound(`OpenCode session ${sessionId} not found for ${rootPath}`);
      }
      const messages = capMessages(toCanvasMessages(await readMessages(sessionId)), maxMessages);
      const firstUser = firstUserText(messages);
      const title = cleanTitle(session.title, firstUser, `OpenCode ${session.id.slice(0, 8)}`);
      return {
        provider: "opencode",
        sessionId,
        title,
        prompt: firstUser.slice(0, 4_000) || title,
        summary: oneLine(lastAssistantText(messages) || firstUser).slice(0, 600),
        preview: oneLine(firstUser || title).slice(0, 160),
        messageCount: messages.length,
        messages,
        origin: { provider: "opencode", sessionId, cwd: rootPath },
        createdAt: iso(session.time.created),
        updatedAt: iso(session.time.updated),
      };
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function nextCursor(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function asSessionInfo(value: unknown): SessionInfo | undefined {
  const record = asRecord(value);
  if (typeof record.id !== "string" || !asRecord(record.time).created || !asRecord(record.time).updated) return undefined;
  const location = asRecord(record.location);
  return {
    id: record.id,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(typeof location.directory === "string" ? { location: { directory: location.directory } } : {}),
    time: { created: Number(asRecord(record.time).created), updated: Number(asRecord(record.time).updated) },
  };
}

function asSessionMessage(value: unknown): SessionMessage | undefined {
  const record = asRecord(value);
  if (typeof record.id !== "string" || typeof record.type !== "string") return undefined;
  const time = asRecord(record.time);
  return {
    id: record.id,
    type: record.type,
    ...(typeof time.created === "number" || typeof time.completed === "number"
      ? { time: { ...(typeof time.created === "number" ? { created: time.created } : {}), ...(typeof time.completed === "number" ? { completed: time.completed } : {}) } }
      : {}),
    ...(typeof record.text === "string" ? { text: record.text } : {}),
    ...(Array.isArray(record.content) ? { content: record.content as NonNullable<SessionMessage["content"]> } : {}),
  };
}

function toCanvasMessages(messages: SessionMessage[]): CanvasMessage[] {
  const result: CanvasMessage[] = [];
  for (const message of messages) {
    const timestamp = iso(message.time?.created);
    if (message.type === "user") {
      const text = cleanUserText(message.text ?? "");
      if (text) result.push(canvasMessage("user", text, timestamp));
      continue;
    }
    if (message.type !== "assistant") continue;
    for (const part of message.content ?? []) {
      if (part.type === "text" && typeof part.text === "string") {
        const text = part.text.trim();
        if (text) result.push(canvasMessage("assistant", text, iso(part.time?.created ?? message.time?.created)));
      } else if (part.type === "tool") {
        const state = part.state ?? {};
        const output = toolOutput(state.content);
        const error = errorText(state.error);
        const exitCode = exitCodeOf(state.metadata);
        const input = state.input === undefined ? "" : safeJson(state.input);
        const content = [input, output].filter(Boolean).join("\n→ ") || "工具调用";
        result.push({
          id: createId("msg"),
          role: "tool",
          content,
          timestamp: iso(part.time?.created ?? message.time?.created),
          toolName: part.name ?? "tool",
          ...(part.id ? { toolCallId: part.id } : {}),
          ...(state.input !== undefined ? { toolInput: state.input } : {}),
          ...(output ? { toolOutput: output } : {}),
          ...(error ? { toolError: error } : {}),
          ...(exitCode !== undefined ? { toolExitCode: exitCode } : {}),
          ...(state.status === "streaming" ? { toolStatus: "pending" as const }
            : state.status === "pending" || state.status === "running" || state.status === "completed" || state.status === "error"
              ? { toolStatus: state.status }
              : {}),
        });
      }
    }
  }
  return result;
}

function canvasMessage(role: CanvasMessage["role"], content: string, timestamp: string): CanvasMessage {
  return { id: createId("msg"), role, content, timestamp };
}

function toolOutput(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((item) => {
    const record = asRecord(item);
    return typeof record.text === "string" ? record.text : "";
  }).filter(Boolean).join("\n");
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  const record = asRecord(error);
  if (typeof record.message === "string") return record.message;
  const data = asRecord(record.data);
  return typeof data.message === "string" ? data.message : "";
}

function exitCodeOf(metadata: unknown): number | undefined {
  const exit = asRecord(metadata).exit;
  if (typeof exit === "number" && Number.isFinite(exit)) return exit;
  if (typeof exit === "string" && /^-?\d+$/.test(exit)) return Number(exit);
  return undefined;
}

function firstUserText(messages: CanvasMessage[]): string {
  return messages.find((message) => message.role === "user")?.content ?? "";
}

function lastAssistantText(messages: CanvasMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant") return message.content;
  }
  return "";
}

function capMessages(messages: CanvasMessage[], maxMessages: number): CanvasMessage[] {
  if (messages.length <= maxMessages) return messages;
  const kept = messages.slice(-maxMessages);
  const omitted = messages.length - kept.length;
  return [canvasMessage("tool", `已省略较早的 ${omitted} 条消息`, kept[0]?.timestamp ?? new Date().toISOString()), ...kept];
}

function cleanTitle(title: unknown, preview: string, fallback: string): string {
  const candidate = typeof title === "string" ? oneLine(title) : "";
  if (candidate && !/^New session\b/i.test(candidate)) return candidate.slice(0, 80);
  return oneLine(preview).slice(0, 80) || fallback;
}

function cleanUserText(value: string): string {
  return value
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .trim();
}

function safeJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function iso(value: number | undefined): string {
  return new Date(value ?? Date.now()).toISOString();
}
