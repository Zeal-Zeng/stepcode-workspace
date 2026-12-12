import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type {
  CanvasMessage,
  CanvasNodeOrigin,
  ExternalSessionProvider,
  ExternalSessionSummary,
} from "@step-workspace/contracts";
import { notFound } from "./errors.ts";
import { createId } from "./ids.ts";
import { isRecord } from "./json.ts";

export interface OpenCodeSessionStore {
  list(rootPath: string): Promise<ExternalSessionSummary[]>;
  read(sessionId: string, rootPath: string): Promise<ImportedExternalSession>;
}

export interface ExternalSessionStoreOptions {
  claudeProjectsDir?: string;
  /** Preferred OpenCode V2 API reader; the legacy SQLite snapshot remains a fallback. */
  opencodeStore?: OpenCodeSessionStore;
  opencodeDbPath?: string;
  provider?: ExternalSessionProvider;
  maxSessions?: number;
  maxMessages?: number;
}

export interface ImportedExternalSession {
  provider: ExternalSessionProvider;
  sessionId: string;
  title: string;
  prompt: string;
  summary: string;
  preview: string;
  messageCount: number;
  messages: CanvasMessage[];
  origin: CanvasNodeOrigin;
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_MAX_MESSAGES = 400;

export async function listExternalSessions(
  rootPath: string,
  options: ExternalSessionStoreOptions = {},
): Promise<ExternalSessionSummary[]> {
  const tasks: Array<Promise<ExternalSessionSummary[]>> = [];
  if (!options.provider || options.provider === "claude-code") {
    tasks.push(listClaudeSessions(rootPath, options));
  }
  if (!options.provider || options.provider === "opencode") {
    tasks.push((async () => {
      if (options.opencodeStore) {
        try {
          return await options.opencodeStore.list(rootPath);
        } catch {
          // Fall back to the legacy read-only snapshot when the V2 API is unavailable.
        }
      }
      return listOpencodeSessions(rootPath, options);
    })());
  }
  const results = await Promise.all(tasks.map(async (task) => {
    try {
      return await task;
    } catch {
      return [];
    }
  }));
  return results.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function readExternalSession(
  provider: ExternalSessionProvider,
  sessionId: string,
  rootPath: string,
  options: ExternalSessionStoreOptions = {},
): Promise<ImportedExternalSession> {
  if (provider === "claude-code") return readClaudeSession(sessionId, rootPath, options);
  if (options.opencodeStore) {
    try {
      return await options.opencodeStore.read(sessionId, rootPath);
    } catch {
      // Fall back to the legacy read-only snapshot when the V2 API is unavailable.
    }
  }
  return readOpencodeSession(sessionId, rootPath, options);
}

function claudeProjectsDir(options: ExternalSessionStoreOptions): string {
  return options.claudeProjectsDir ?? join(homedir(), ".claude", "projects");
}

function opencodeDbPath(options: ExternalSessionStoreOptions): string {
  return options.opencodeDbPath ?? join(homedir(), ".local", "share", "opencode", "opencode.db");
}

function encodeClaudeProjectDir(rootPath: string): string {
  return rootPath.replace(/[/.]/g, "-");
}

function fileMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function claudeCandidateFiles(rootPath: string, options: ExternalSessionStoreOptions): string[] {
  const root = claudeProjectsDir(options);
  if (!existsSync(root)) return [];
  const encoded = join(root, encodeClaudeProjectDir(rootPath));
  const dirs = existsSync(encoded)
    ? [encoded]
    : readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(root, entry.name));
  const files: string[] = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith("agent-")) continue;
      files.push(join(dir, entry.name));
    }
  }
  return files
    .sort((a, b) => fileMtime(b) - fileMtime(a))
    .slice(0, options.maxSessions ?? Number.POSITIVE_INFINITY);
}

async function listClaudeSessions(
  rootPath: string,
  options: ExternalSessionStoreOptions,
): Promise<ExternalSessionSummary[]> {
  const sessions: ExternalSessionSummary[] = [];
  for (const file of claudeCandidateFiles(rootPath, options)) {
    const parsed = await parseClaudeSessionFile(file, rootPath, options);
    if (!parsed) continue;
    sessions.push({
      provider: "claude-code",
      id: parsed.sessionId,
      title: parsed.title,
      cwd: parsed.origin.cwd,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      messageCount: parsed.messageCount,
      preview: parsed.preview,
    });
  }
  return sessions;
}

async function readClaudeSession(
  sessionId: string,
  rootPath: string,
  options: ExternalSessionStoreOptions,
): Promise<ImportedExternalSession> {
  const direct = join(claudeProjectsDir(options), encodeClaudeProjectDir(rootPath), `${sessionId}.jsonl`);
  const file = existsSync(direct)
    ? direct
    : claudeCandidateFiles(rootPath, options).find((candidate) => basename(candidate, ".jsonl") === sessionId);
  if (!file) throw notFound(`Claude Code session ${sessionId} not found for ${rootPath}`);
  const parsed = await parseClaudeSessionFile(file, rootPath, options);
  if (!parsed) throw notFound(`Claude Code session ${sessionId} not found for ${rootPath}`);
  return parsed;
}

interface ClaudeEntry {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  timestamp?: string;
  cwd?: string;
  sessionId?: string;
  leafUuid?: string;
  message?: { role?: string; content?: unknown };
}

async function parseClaudeSessionFile(
  file: string,
  rootPath: string,
  options: ExternalSessionStoreOptions,
): Promise<ImportedExternalSession | null> {
  const fallbackTime = new Date(fileMtime(file) || Date.now()).toISOString();
  const byUuid = new Map<string, ClaudeEntry>();
  let lastLeaf: string | null = null;
  let lastMessageUuid: string | null = null;
  let sessionId: string | null = null;
  let cwd: string | null = null;

  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry: ClaudeEntry;
    try {
      entry = JSON.parse(line) as ClaudeEntry;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.sessionId === "string") sessionId ??= entry.sessionId;
    if (typeof entry.cwd === "string") cwd ??= entry.cwd;
    if (entry.type === "last-prompt" && typeof entry.leafUuid === "string") lastLeaf = entry.leafUuid;
    if (
      typeof entry.uuid === "string"
      && (entry.type === "user" || entry.type === "assistant" || entry.type === "system" || entry.type === "attachment")
    ) {
      byUuid.set(entry.uuid, entry);
      if (entry.type === "user" || entry.type === "assistant") lastMessageUuid = entry.uuid;
    }
  }

  if (cwd && cwd !== rootPath) return null;
  const chain = buildClaudeChain(byUuid, lastLeaf ?? lastMessageUuid);
  const ordered = chain.length > 0 ? chain : [...byUuid.values()];
  const messages = claudeMessages(ordered, fallbackTime);
  const resolvedId = sessionId ?? basename(file, ".jsonl");
  return buildImportedSession(
    "claude-code",
    resolvedId,
    rootPath,
    firstUserText(messages),
    lastAssistantText(messages),
    messages,
    fallbackTime,
    options,
  );
}

function buildClaudeChain(byUuid: Map<string, ClaudeEntry>, leaf: string | null): ClaudeEntry[] {
  if (!leaf) return [];
  const chain: ClaudeEntry[] = [];
  const seen = new Set<string>();
  let current: string | null | undefined = leaf;
  while (current && byUuid.has(current) && !seen.has(current)) {
    seen.add(current);
    chain.push(byUuid.get(current)!);
    current = byUuid.get(current)!.parentUuid;
  }
  chain.reverse();
  return chain;
}

function claudeMessages(entries: ClaudeEntry[], fallbackTime: string): CanvasMessage[] {
  const messages: CanvasMessage[] = [];
  const toolNames = new Map<string, string>();
  for (const entry of entries) {
    if (entry.isSidechain) continue;
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    const role = entry.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    if (entry.type === "user" && entry.isMeta) continue;
    const timestamp = normalizeIso(entry.timestamp, fallbackTime);
    const content = entry.message?.content;
    if (typeof content === "string") {
      const text = role === "user" ? cleanUserText(content) : content.trim();
      if (text) messages.push(canvasMessage(role, text, timestamp));
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        const text = role === "user" ? cleanUserText(block.text) : block.text.trim();
        if (text) messages.push(canvasMessage(role, text, timestamp));
      } else if (role === "assistant" && block.type === "tool_use" && typeof block.name === "string") {
        const id = typeof block.id === "string" ? block.id : "";
        if (id) toolNames.set(id, block.name);
        messages.push(canvasMessage("tool", safeJson(block.input), timestamp, block.name));
      } else if (role === "user" && block.type === "tool_result") {
        const toolId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const text = extractBlockText(block.content);
        if (text) {
          messages.push(canvasMessage("tool", truncate(text, 600), timestamp, toolNames.get(toolId) ?? "tool_result"));
        }
      }
    }
  }
  return messages;
}

interface SqliteStatementLike {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

function openOpencodeDatabase(path: string): SqliteDatabaseLike | null {
  if (!existsSync(path)) return null;
  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabaseLike;
    };
    return new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  } catch {
    return null;
  }
}

async function listOpencodeSessions(
  rootPath: string,
  options: ExternalSessionStoreOptions,
): Promise<ExternalSessionSummary[]> {
  const db = openOpencodeDatabase(opencodeDbPath(options));
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT s.id, s.title, s.time_created, s.time_updated,
        (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS message_count
      FROM session s
      WHERE s.directory = ? AND s.time_archived IS NULL
      ORDER BY s.time_updated DESC
      LIMIT ?
    `).all(rootPath, options.maxSessions ?? -1) as Array<{
      id: string;
      title: string;
      time_created: number;
      time_updated: number;
      message_count: number;
    }>;
    const previewStatement = db.prepare(`
      SELECT p.data AS data
      FROM part p JOIN message m ON m.id = p.message_id
      WHERE p.session_id = ?
        AND json_extract(m.data, '$.role') = 'user'
        AND json_extract(p.data, '$.type') = 'text'
      ORDER BY p.time_created
      LIMIT 1
    `);
    const now = new Date().toISOString();
    return rows.map((row) => {
      const preview = firstText(previewStatement.get(row.id));
      const title = cleanTitle(row.title, preview, `OpenCode ${row.id.slice(0, 8)}`);
      return {
        provider: "opencode" as const,
        id: row.id,
        title,
        cwd: rootPath,
        createdAt: isoFromMs(row.time_created, now),
        updatedAt: isoFromMs(row.time_updated, now),
        messageCount: Number(row.message_count ?? 0),
        preview: preview || title,
      };
    });
  } finally {
    db.close();
  }
}

async function readOpencodeSession(
  sessionId: string,
  rootPath: string,
  options: ExternalSessionStoreOptions,
): Promise<ImportedExternalSession> {
  const db = openOpencodeDatabase(opencodeDbPath(options));
  if (!db) throw notFound(`OpenCode database not found`);
  try {
    const session = db.prepare(`
      SELECT id, directory, title, time_created, time_updated
      FROM session
      WHERE id = ? AND time_archived IS NULL
    `).get(sessionId) as {
      id: string;
      directory: string;
      title: string;
      time_created: number;
      time_updated: number;
    } | undefined;
    if (!session || session.directory !== rootPath) {
      throw notFound(`OpenCode session ${sessionId} not found for ${rootPath}`);
    }
    const messageRows = db.prepare(`
      SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id
    `).all(sessionId) as Array<{ id: string; time_created: number; data: string }>;
    const partRows = db.prepare(`
      SELECT id, message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created, id
    `).all(sessionId) as Array<{ id: string; message_id: string; time_created: number; data: string }>;
    const partsByMessage = new Map<string, Array<{ id: string; time_created: number; data: string }>>();
    for (const part of partRows) {
      const list = partsByMessage.get(part.message_id);
      if (list) list.push(part);
      else partsByMessage.set(part.message_id, [part]);
    }
    const messages: CanvasMessage[] = [];
    for (const row of messageRows) {
      const meta = parseJson(row.data);
      const role = meta?.role === "assistant" ? "assistant" : meta?.role === "user" ? "user" : null;
      if (!role) continue;
      for (const part of partsByMessage.get(row.id) ?? []) {
        const data = parseJson(part.data);
        if (!data) continue;
        const timestamp = isoFromMs(part.time_created, isoFromMs(row.time_created, new Date().toISOString()));
        if (data.type === "text" && typeof data.text === "string") {
          const text = role === "user" ? cleanUserText(data.text) : data.text.trim();
          if (text) messages.push(canvasMessage(role, text, timestamp));
        } else if (data.type === "tool") {
          const name = typeof data.tool === "string" ? data.tool : "tool";
          messages.push(canvasMessage("tool", formatOpencodeTool(data), timestamp, name));
        }
      }
    }
    const now = new Date().toISOString();
    return buildImportedSession(
      "opencode",
      session.id,
      rootPath,
      firstUserText(messages),
      lastAssistantText(messages),
      messages,
      isoFromMs(session.time_created, now),
      options,
      isoFromMs(session.time_updated, now),
      cleanTitle(session.title, firstUserText(messages), `OpenCode ${session.id.slice(0, 8)}`),
    );
  } finally {
    db.close();
  }
}

function buildImportedSession(
  provider: ExternalSessionProvider,
  sessionId: string,
  rootPath: string,
  firstUser: string,
  lastAssistant: string,
  messages: CanvasMessage[],
  fallbackTime: string,
  options: ExternalSessionStoreOptions,
  updatedAtOverride?: string,
  titleOverride?: string,
): ImportedExternalSession {
  const preview = oneLine(firstUser).slice(0, 160);
  const title = titleOverride ?? cleanTitle(firstUser, preview, `${provider} ${sessionId.slice(0, 8)}`);
  const createdAt = messages[0]?.timestamp ?? fallbackTime;
  const updatedAt = updatedAtOverride ?? messages.at(-1)?.timestamp ?? fallbackTime;
  return {
    provider,
    sessionId,
    title,
    prompt: firstUser.slice(0, 4_000) || title,
    summary: oneLine(lastAssistant).slice(0, 600) || oneLine(firstUser).slice(0, 600),
    preview: preview || title,
    messageCount: messages.length,
    messages: capMessages(messages, options.maxMessages ?? DEFAULT_MAX_MESSAGES),
    origin: { provider, sessionId, cwd: rootPath },
    createdAt,
    updatedAt,
  };
}

function formatOpencodeTool(data: Record<string, unknown>): string {
  const state = isRecord(data.state) ? data.state : {};
  const input = state.input;
  const inputText = input === undefined ? "" : typeof input === "string" ? input : safeJson(input);
  const output = typeof state.output === "string" ? state.output : "";
  const head = inputText ? truncate(oneLine(inputText), 400) : "(no input)";
  return output ? `${head}\n→ ${truncate(oneLine(output), 600)}` : head;
}

function firstText(row: unknown): string {
  if (!isRecord(row) || typeof row.data !== "string") return "";
  const data = parseJson(row.data);
  return data && typeof data.text === "string" ? oneLine(data.text).slice(0, 160) : "";
}

function cleanTitle(title: unknown, preview: string, fallback: string): string {
  const candidate = typeof title === "string" ? oneLine(title) : "";
  if (candidate && !/^New session\b/i.test(candidate)) return candidate.slice(0, 80);
  return oneLine(preview).slice(0, 80) || fallback;
}

function canvasMessage(
  role: CanvasMessage["role"],
  content: string,
  timestamp: string,
  toolName?: string,
): CanvasMessage {
  return {
    id: createId("msg"),
    role,
    content,
    timestamp,
    ...(toolName ? { toolName } : {}),
  };
}

function cleanUserText(value: string): string {
  const text = value
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .trim();
  if (!text || /^<(local-command|command-|system-reminder)/.test(text)) return "";
  return text;
}

function extractBlockText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function firstUserText(messages: CanvasMessage[]): string {
  return messages.find((message) => message.role === "user")?.content ?? "";
}

function lastAssistantText(messages: CanvasMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === "assistant") return messages[index]!.content;
  }
  return "";
}

function capMessages(messages: CanvasMessage[], max: number): CanvasMessage[] {
  if (messages.length <= max) return messages;
  const kept = messages.slice(-max);
  const omitted = messages.length - kept.length;
  return [
    canvasMessage("tool", `已省略较早的 ${omitted} 条消息`, kept[0]?.timestamp ?? new Date().toISOString(), "import"),
    ...kept,
  ];
}

function truncate(value: string, max: number): string {
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeIso(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : fallback;
}

function isoFromMs(value: unknown, fallback: string): string {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : fallback;
}

function safeJson(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseJson(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}




