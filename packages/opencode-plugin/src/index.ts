import { OpenCode, type SessionMessageInfo } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { Plugin } from "@opencode/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import {
  workspaceRpcSchema,
  type NativeMessage,
  type OpencodeWorkspaceEvent,
  type SessionPort,
} from "./rpc.ts";
import { WorkspaceRuntime, type EventSink } from "./runtime.ts";
import { execute } from "./rpc-errors.ts";
import { WorkspaceStore } from "./store.ts";

export function toNativeMessage(message: SessionMessageInfo): NativeMessage {
  if (message.type === "user") {
    return { id: message.id, type: message.type, text: message.text, time: message.time };
  }
  if (message.type === "assistant") {
    const error = message.error as { name?: unknown; message?: unknown } | undefined;
    return {
      id: message.id,
      type: message.type,
      time: message.time,
      content: message.content.map((part) => {
        if (part.type === "text") return { type: part.type, text: part.text };
        if (part.type === "tool") {
          return {
            type: part.type,
            tool: part.name,
            callID: part.id,
            state: {
              status: part.state.status,
              input: part.state.input,
              ...(part.state.status === "completed" ? { content: part.state.content, metadata: part.state.metadata } : {}),
              ...(part.state.status === "error" ? { content: part.state.content, error: part.state.error } : {}),
            },
          };
        }
        return { type: part.type };
      }),
      ...(error ? { error: { ...(typeof error.name === "string" ? { name: error.name } : {}), ...(typeof error.message === "string" ? { message: error.message } : {}) } } : {}),
      ...(message.cost !== undefined ? { cost: message.cost } : {}),
      ...(message.tokens ? { tokens: message.tokens } : {}),
    };
  }
  return { id: message.id, type: message.type, time: message.time };
}

async function createSessionPort(ctx: Plugin.Context): Promise<SessionPort> {
  const native = ctx.session as unknown as SessionPort;
  const discovered = await Service.discover();
  if (!discovered) {
    throw new Error("OpenCode service discovery is unavailable; cannot read authoritative session history");
  }
  const auth = discovered.auth;
  const client = OpenCode.make({
    baseUrl: discovered.url,
    ...(auth ? { headers: { authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` } } : {}),
  });
  return {
    ...native,
    messages: async (input) => {
      const page = await client.message.list({ sessionID: input.sessionID, limit: 100, order: "asc" });
      return page.data.map(toNativeMessage);
    },
  };
}

const refreshEvents = [
  "session.created",
  "session.renamed",
  "session.metadata.updated",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "session.usage.updated",
  "session.status",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.delivered",
  "session.text.ended",
  "session.tool.success",
  "session.tool.failed",
  "permission.asked",
  "permission.replied",
] as const;

export default Plugin.define({
  id: "step-workspace",
  async setup(ctx) {
    const store = new WorkspaceStore(ctx.storage);
    await store.load();
    const sessions = await createSessionPort(ctx);
    let registration: RpcRegistration<typeof workspaceRpcSchema> | undefined;
    const emit: EventSink = async (_workspaceId, event: OpencodeWorkspaceEvent) => {
      await registration?.events.emit("updated", { event });
    };
    const runtime = new WorkspaceRuntime(store, sessions, emit);

    registration = await ctx.rpc.register(workspaceRpcSchema, {
      listWorkspaces: (input, call) => execute(call, () => ({ workspaces: store.list(input.directory) })),
      createWorkspace: (input, call) => execute(call, () => runtime.createWorkspace({
        name: input.name,
        rootPath: input.rootPath,
        ...(input.autonomyLevel ? { autonomyLevel: input.autonomyLevel } : {}),
      })),
      getWorkspace: (input, call) => execute(call, () => store.get(input.workspaceId)),
      getEvents: (input, call) => execute(call, () => store.events(input.workspaceId, input.after)),
      createNode: (input, call) => execute(call, () => runtime.createNode({
        workspaceId: input.workspaceId,
        prompt: input.prompt,
        ...(input.parentNodeId ? { parentNodeId: input.parentNodeId } : {}),
        ...(input.harness ? { harness: input.harness } : {}),
      })),
      sendNodeMessage: (input, call) => execute(call, () => runtime.sendNodeMessage(input)),
      stopNode: (input, call) => execute(call, () => runtime.stopNode(input)),
      setNodeArchived: (input, call) => execute(call, () => runtime.setNodeArchived(input)),
      renameNode: (input, call) => execute(call, () => runtime.renameNode(input)),
      listExternalSessions: (input, call) => execute(call, async () => ({
        sessions: await runtime.listExternalSessions({
          workspaceId: input.workspaceId,
          ...(input.provider ? { provider: input.provider } : {}),
        }),
      })),
      importExternalSessions: (input, call) => execute(call, () => runtime.importExternalSessions(input)),
    });

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let syncing = false;
    let again = false;
    const sync = async () => {
      if (syncing) {
        again = true;
        return;
      }
      syncing = true;
      try {
        do {
          again = false;
          await runtime.syncAll();
        } while (again);
      } finally {
        syncing = false;
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void sync().catch((error) => console.error("[step-workspace] sync failed", error)), 150);
    };
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: [...refreshEvents], signal: controller.signal })) {
          if (event.type.startsWith("session.") || event.type.startsWith("permission.")) schedule();
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[step-workspace] event subscription failed", error);
      }
    })();

    return async () => {
      controller.abort();
      clearTimeout(timer);
      await registration?.dispose();
    };
  },
});
