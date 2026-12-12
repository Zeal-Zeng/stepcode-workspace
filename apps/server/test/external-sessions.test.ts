import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessAdapter,
  HarnessEvent,
  HarnessInput,
  HarnessSessionHandle,
  StartSessionOptions,
} from "@step-workspace/harness";
import { HarnessRegistry } from "@step-workspace/harness";
import { createApp } from "../src/app.ts";
import { listExternalSessions, readExternalSession } from "../src/external-sessions.ts";
import { InMemoryWorkspaceRepository } from "../src/repository.ts";
import { SimpleSessionRuntime } from "../src/simple-session-runtime.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface SqliteStatement {
  run(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "step-workspace-external-test-"));
  roots.push(root);
  const workspaceDir = join(root, "workspace");
  const claudeRoot = join(root, "claude");
  const projectDir = join(claudeRoot, workspaceDir.replace(/[/.]/g, "-"));
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "sess-claude.jsonl"), claudeJsonl(workspaceDir));
  const otherDir = join(claudeRoot, "-tmp-other");
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(otherDir, "sess-other.jsonl"), claudeJsonl("/tmp/other", "sess-other"));
  const dbPath = join(root, "opencode.db");
  createOpencodeDb(dbPath, workspaceDir);
  return { root, workspaceDir, claudeRoot, dbPath };
}

function claudeJsonl(cwd: string, sessionId = "sess-claude"): string {
  const base = { cwd, sessionId, version: "2.0", gitBranch: "main" };
  const lines = [
    { ...base, type: "mode", mode: "normal" },
    {
      ...base,
      type: "user",
      uuid: "u1",
      parentUuid: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: "Fix the login bug" },
    },
    {
      ...base,
      type: "assistant",
      uuid: "a-old",
      parentUuid: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "assistant", content: "old branch" },
    },
    {
      ...base,
      type: "assistant",
      uuid: "a1",
      parentUuid: "u1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Looking into it" },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "login.ts" } },
        ],
      },
    },
    {
      ...base,
      type: "user",
      uuid: "u2",
      parentUuid: "a1",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: "export function login() {}" }] }],
      },
    },
    {
      ...base,
      type: "assistant",
      uuid: "a2",
      parentUuid: "u2",
      timestamp: "2026-01-01T00:00:04.000Z",
      message: { role: "assistant", content: "Fixed the login bug." },
    },
    { ...base, type: "last-prompt", leafUuid: "a2" },
  ];
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

function createOpencodeDb(path: string, cwd: string): void {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => SqliteDatabase };
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
  `);
  const base = Date.parse("2026-02-01T00:00:00.000Z");
  const insertSession = db.prepare(
    "INSERT INTO session (id, directory, title, time_created, time_updated, time_archived) VALUES (?,?,?,?,?,?)",
  );
  insertSession.run("oc-1", cwd, "New session - 2026-02-01", base, base + 4_000, null);
  insertSession.run("oc-other", "/tmp/other", "Other", base, base + 1_000, null);
  const insertMessage = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)");
  insertMessage.run("m1", "oc-1", base, JSON.stringify({ role: "user" }));
  insertMessage.run("m2", "oc-1", base + 1_000, JSON.stringify({ role: "assistant" }));
  insertMessage.run("m3", "oc-1", base + 2_000, JSON.stringify({ role: "user" }));
  const insertPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)");
  insertPart.run("p1", "m1", "oc-1", base, JSON.stringify({ type: "text", text: "Add tests" }));
  insertPart.run("p2", "m2", "oc-1", base + 1_000, JSON.stringify({ type: "reasoning", text: "hidden" }));
  insertPart.run("p3", "m2", "oc-1", base + 1_001, JSON.stringify({
    type: "tool",
    tool: "bash",
    state: { status: "completed", input: { command: "pnpm test" }, output: "ok" },
  }));
  insertPart.run("p4", "m2", "oc-1", base + 1_002, JSON.stringify({ type: "text", text: "Tests pass" }));
  insertPart.run("p5", "m3", "oc-1", base + 2_000, JSON.stringify({ type: "text", text: "Thanks" }));
  db.close();
}

describe("external session import", () => {
  it("lists Claude Code sessions for the exact workspace and follows the active branch", async () => {
    const { claudeRoot, workspaceDir, dbPath, root } = fixture();
    const options = { claudeProjectsDir: claudeRoot, opencodeDbPath: join(root, "missing.db") };
    const sessions = await listExternalSessions(workspaceDir, options);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      provider: "claude-code",
      id: "sess-claude",
      title: "Fix the login bug",
      cwd: workspaceDir,
      messageCount: 5,
      preview: "Fix the login bug",
    });

    const session = await readExternalSession("claude-code", "sess-claude", workspaceDir, options);
    expect(session.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
    expect(session.messages.map((message) => message.content).join("\n")).not.toContain("old branch");
    expect(session.messages[2]).toMatchObject({ toolName: "Read", content: '{"file_path":"login.ts"}' });
    expect(session.messages[3]).toMatchObject({ toolName: "Read", content: "export function login() {}" });
    expect(session.summary).toBe("Fixed the login bug.");
    expect(session.origin).toEqual({ provider: "claude-code", sessionId: "sess-claude", cwd: workspaceDir });
    expect(dbPath).toContain("opencode.db");
  });

  it("reads OpenCode sessions from a read-only SQLite snapshot", async () => {
    const { claudeRoot, workspaceDir, dbPath, root } = fixture();
    const options = { claudeProjectsDir: join(root, "missing"), opencodeDbPath: dbPath };
    const sessions = await listExternalSessions(workspaceDir, options);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      provider: "opencode",
      id: "oc-1",
      title: "Add tests",
      cwd: workspaceDir,
      messageCount: 3,
      preview: "Add tests",
    });

    const session = await readExternalSession("opencode", "oc-1", workspaceDir, options);
    expect(session.messages.map((message) => message.role)).toEqual(["user", "tool", "assistant", "user"]);
    expect(session.messages[1]?.content).toContain("pnpm test");
    expect(session.messages[1]?.content).toContain("ok");
    expect(session.messages.map((message) => message.content).join("\n")).not.toContain("hidden");
    expect(session.title).toBe("Add tests");
    expect(session.summary).toBe("Tests pass");
  });

  it("prefers the OpenCode V2 API store over the legacy SQLite snapshot", async () => {
    const { workspaceDir, root } = fixture();
    const imported = {
      provider: "opencode" as const,
      sessionId: "ses_api",
      title: "API session",
      prompt: "hello",
      summary: "world",
      preview: "hello",
      messageCount: 2,
      messages: [
        { id: "m1", role: "user" as const, content: "hello", timestamp: "2026-01-01T00:00:00.000Z" },
        { id: "m2", role: "assistant" as const, content: "world", timestamp: "2026-01-01T00:00:01.000Z" },
      ],
      origin: { provider: "opencode" as const, sessionId: "ses_api", cwd: workspaceDir },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    const sessions = await listExternalSessions(workspaceDir, {
      claudeProjectsDir: join(root, "missing"),
      opencodeDbPath: join(root, "missing.db"),
      opencodeStore: {
        async list() {
          return [{ provider: "opencode", id: "ses_api", title: "API session", cwd: workspaceDir, createdAt: imported.createdAt, updatedAt: imported.updatedAt, messageCount: 2, preview: "hello" }];
        },
        async read() {
          return imported;
        },
      },
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ provider: "opencode", id: "ses_api", title: "API session" });
    await expect(readExternalSession("opencode", "ses_api", workspaceDir, {
      opencodeDbPath: join(root, "missing.db"),
      opencodeStore: { async list() { return []; }, async read() { return imported; } },
    })).resolves.toMatchObject({ sessionId: "ses_api", summary: "world" });
  });

  it("returns no sessions when external stores are absent", async () => {
    const { workspaceDir, root } = fixture();
    const sessions = await listExternalSessions(workspaceDir, {
      claudeProjectsDir: join(root, "missing"),
      opencodeDbPath: join(root, "missing.db"),
    });
    expect(sessions).toEqual([]);
  });

  it("imports sessions as completed canvas nodes and skips duplicates", async () => {
    const { root, workspaceDir, claudeRoot, dbPath } = fixture();
    const app = await createApp({
      dataFile: join(root, "data.json"),
      harnesses: [unusedAdapter()],
      externalSessions: { claudeProjectsDir: claudeRoot, opencodeDbPath: dbPath },
    });
    try {
      await app.ready();
      const created = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Import", rootPath: workspaceDir },
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().workspace.workspace.id;

      const listed = await app.inject({ method: "GET", url: `/api/workspaces/${id}/external-sessions` });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().sessions).toHaveLength(2);

      const payload = {
        sessions: [
          { provider: "claude-code", id: "sess-claude" },
          { provider: "opencode", id: "oc-1" },
        ],
      };
      const imported = await app.inject({ method: "POST", url: `/api/workspaces/${id}/import`, payload });
      expect(imported.statusCode).toBe(201);
      const result = imported.json();
      expect(result.nodes).toHaveLength(2);
      expect(result.skipped).toBe(0);
      expect(result.nodes.every((node: { status: string; harness: string; harnessSessionId: string | null; origin?: { provider: string; sessionId: string } }) => (
        node.status === "completed"
        && Boolean(node.origin)
        && node.harnessSessionId === (node.origin?.provider === "opencode" ? node.origin.sessionId : null)
      ))).toBe(true);
      expect(result.nodes.find((node: { origin?: { provider: string } }) => node.origin?.provider === "opencode"))
        .toMatchObject({ harness: "opencode", harnessSessionId: "oc-1" });

      const view = await app.inject({ method: "GET", url: `/api/workspaces/${id}` });
      expect(view.json().workspace.canvasNodes).toHaveLength(2);

      const again = await app.inject({ method: "POST", url: `/api/workspaces/${id}/import`, payload });
      expect(again.statusCode).toBe(201);
      expect(again.json().nodes).toHaveLength(0);
      expect(again.json().skipped).toBe(2);
    } finally {
      await app.close();
    }
  });

  it("continues an imported node with its imported history", async () => {
    const { workspaceDir, claudeRoot, dbPath } = fixture();
    const repository = new InMemoryWorkspaceRepository();
    const adapter = new RecordingAdapter();
    const runtime = new SimpleSessionRuntime(repository, new HarnessRegistry([adapter]), { runTimeoutMs: 1_000 });
    const workspace = repository.createWorkspace({ name: "Continue", rootPath: workspaceDir });
    const parsed = await readExternalSession("claude-code", "sess-claude", workspaceDir, {
      claudeProjectsDir: claudeRoot,
      opencodeDbPath: dbPath,
    });
    const imported = runtime.importNodes(workspace.workspace.id, [{
      title: parsed.title,
      prompt: parsed.prompt,
      summary: parsed.summary,
      messages: parsed.messages,
      origin: parsed.origin,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    }]);
    expect(imported.nodes).toHaveLength(1);
    const node = imported.nodes[0]!;
    const updated = await runtime.sendMessage(workspace.workspace.id, node.id, "Add a regression test");
    expect(updated.status).toBe("completed");
    expect(adapter.prompts[0]).toContain("Previous conversation:");
    expect(adapter.prompts[0]).toContain("Fix the login bug");
    expect(adapter.prompts[0]).toContain("Add a regression test");
    expect(updated.messages.map((message) => message.role)).toEqual([
      "user", "assistant", "tool", "tool", "assistant", "user", "assistant",
    ]);
    expect(updated.messages[5]?.content).toBe("Add a regression test");
  });
});

function unusedAdapter(): HarnessAdapter {
  return {
    id: "stepcode",
    name: "unused",
    async startSession() {
      throw new Error("unexpected startSession");
    },
    async healthCheck() {
      return { ok: true, version: "unused" };
    },
  };
}

class RecordingSession implements HarnessSessionHandle {
  constructor(readonly id: string, private readonly prompts: string[]) {}

  async send(input: HarnessInput): Promise<void> {
    if (input.type === "prompt") this.prompts.push(input.text);
    const events: HarnessEvent[] = [
      { type: "assistant_message", text: JSON.stringify({ summary: "continued", childSessions: [] }) },
      { type: "settled" },
    ];
    for (const event of events) {
      for (const listener of this.listeners) listener(event);
    }
  }

  private readonly listeners = new Set<(event: HarnessEvent) => void>();

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

class RecordingAdapter implements HarnessAdapter {
  readonly id = "stepcode" as const;
  readonly name = "recording";
  readonly prompts: string[] = [];
  private counter = 0;

  async startSession(_options: StartSessionOptions): Promise<HarnessSessionHandle> {
    return new RecordingSession(`recording-${++this.counter}`, this.prompts);
  }

  async healthCheck(): Promise<{ ok: boolean; version: string }> {
    return { ok: true, version: "recording-1" };
  }
}
