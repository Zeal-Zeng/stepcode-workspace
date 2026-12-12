import { describe, expect, it } from "vitest";
import { createOpenCodeSessionStore } from "../src/opencode-session-store.ts";

const rootPath = "/tmp/ws";
const session = {
  id: "ses_1",
  title: "Native session",
  location: { directory: rootPath },
  time: { created: 1_000, updated: 2_000 },
};

describe("OpenCode V2 session store", () => {
  it("lists sessions and follows cursors without combining them with order", async () => {
    const requests: Array<{ url: URL; authorization: string | null }> = [];
    const store = createOpenCodeSessionStore({
      serverUrl: "http://127.0.0.1:4096",
      username: "opencode",
      password: "secret",
      maxSessions: 2,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
        if (url.pathname === "/api/session" && !url.searchParams.has("cursor")) {
          return json({ data: [session], cursor: { next: "sessions-2" } });
        }
        if (url.pathname === "/api/session" && url.searchParams.get("cursor") === "sessions-2") {
          return json({ data: [{ ...session, id: "ses_2", title: "Second" }], cursor: { next: null } });
        }
        if (url.pathname === "/api/session/ses_1/message" && url.searchParams.get("cursor") === "messages-2") {
          return json({
            data: [{ id: "m1", type: "user", text: "hello", time: { created: 1_100 } }],
            cursor: { next: null },
          });
        }
        if (url.pathname === "/api/session/ses_1/message") {
          return json({
            data: [
              { id: "m3", type: "user", text: "again", time: { created: 1_300 } },
              { id: "m2", type: "assistant", content: [{ type: "text", text: "first reply" }], time: { created: 1_200 } },
            ],
            cursor: { next: "messages-2" },
          });
        }
        if (url.pathname === "/api/session/ses_2/message") {
          return json({ data: [], cursor: { next: null } });
        }
        throw new Error(`unexpected request ${url}`);
      },
    });

    const sessions = await store.list(rootPath);

    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      provider: "opencode",
      id: "ses_1",
      title: "Native session",
      cwd: rootPath,
      messageCount: 3,
      preview: "hello",
    });
    expect(requests.every((request) => request.authorization === `Basic ${Buffer.from("opencode:secret").toString("base64")}`)).toBe(true);
    const sessionCursor = requests.find((request) => request.url.searchParams.get("cursor") === "sessions-2");
    expect(sessionCursor?.url.searchParams.has("order")).toBe(false);
    expect(sessionCursor?.url.searchParams.has("directory")).toBe(false);
    const messageCursor = requests.find((request) => request.url.searchParams.get("cursor") === "messages-2");
    expect(messageCursor?.url.searchParams.has("order")).toBe(false);
    expect(requests.find((request) => request.url.pathname === "/api/session/ses_1/message")?.url.searchParams.get("order")).toBe("desc");
  });

  it("reads native history and preserves tool details", async () => {
    const store = createOpenCodeSessionStore({
      serverUrl: "http://127.0.0.1:4096",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/session/ses_1") return json({ data: session });
        if (url.pathname === "/api/session/ses_1/message") {
          return json({
            data: [
              {
                id: "m2",
                type: "assistant",
                time: { created: 1_200 },
                content: [
                  { type: "reasoning", text: "hidden" },
                  {
                    type: "tool",
                    id: "call_1",
                    name: "bash",
                    time: { created: 1_250, completed: 1_300 },
                    state: {
                      status: "completed",
                      input: { command: "printf hello" },
                      content: [{ type: "text", text: "hello" }],
                      metadata: { exit: 0 },
                    },
                  },
                  { type: "text", text: "done" },
                ],
              },
              { id: "m1", type: "user", text: "run the check", time: { created: 1_100 } },
            ],
            cursor: { next: null },
          });
        }
        throw new Error(`unexpected request ${url}`);
      },
    });

    const imported = await store.read("ses_1", rootPath);

    expect(imported).toMatchObject({
      provider: "opencode",
      sessionId: "ses_1",
      title: "Native session",
      prompt: "run the check",
      summary: "done",
      origin: { provider: "opencode", sessionId: "ses_1", cwd: rootPath },
    });
    expect(imported.messages.map((message) => message.role)).toEqual(["user", "tool", "assistant"]);
    expect(imported.messages[1]).toMatchObject({
      toolName: "bash",
      toolCallId: "call_1",
      toolInput: { command: "printf hello" },
      toolOutput: "hello",
      toolExitCode: 0,
      toolStatus: "completed",
    });
    expect(imported.messages.map((message) => message.content).join("\n")).not.toContain("hidden");
  });

  it("rejects a native session from another directory", async () => {
    const store = createOpenCodeSessionStore({
      serverUrl: "http://127.0.0.1:4096",
      fetch: async () => json({ data: { ...session, location: { directory: "/tmp/other" } } }),
    });

    await expect(store.read("ses_1", rootPath)).rejects.toThrow(/not found for \/tmp\/ws/);
  });
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}
