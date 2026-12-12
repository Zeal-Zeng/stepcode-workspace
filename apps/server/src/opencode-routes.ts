import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { OpencodeWorkspaceRpc } from "@step-workspace/opencode-plugin/client";

const id = z.string().min(1);
const autonomyLevel = z.enum(["conservative", "balanced", "autonomous"]);
const provider = z.enum(["claude-code", "opencode"]);

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  rootPath: z.string().trim().min(1),
  autonomyLevel: autonomyLevel.optional(),
}).strict();
const createNodeSchema = z.object({
  prompt: z.string().trim().min(1),
  parentNodeId: id.optional(),
  harness: z.literal("opencode").optional(),
}).strict();
const messageSchema = z.object({ message: z.string().trim().min(1) }).strict();
const archiveSchema = z.object({ archived: z.boolean() }).strict();
const renameSchema = z.object({ title: z.string().trim().min(1).max(80) }).strict();
const importSchema = z.object({
  sessions: z.array(z.object({ provider, id }).strict()).min(1).max(50),
}).strict();
const providerQuerySchema = z.object({ provider: provider.optional() }).strict();
const eventsQuerySchema = z.object({ after: z.string().regex(/^\d+$/).optional() }).strict();

export async function registerOpencodeRoutes(app: FastifyInstance, rpc: OpencodeWorkspaceRpc): Promise<void> {
  app.get("/api/workspaces", async () => ({ workspaces: (await rpc.listWorkspaces({})).workspaces }));

  app.get("/api/harnesses", async () => ({ harnesses: [{ id: "opencode", name: "OpenCode" }] }));

  app.post("/api/workspaces", async (request, reply) => {
    const input = createWorkspaceSchema.parse(request.body);
    const workspace = await rpc.createWorkspace(input);
    return reply.code(201).send({ workspace });
  });

  app.get("/api/workspaces/:id", async (request) => ({
    workspace: await rpc.getWorkspace({ workspaceId: (request.params as { id: string }).id }),
  }));

  app.get("/api/workspaces/:id/external-sessions", async (request) => {
    const { id: workspaceId } = request.params as { id: string };
    const { provider: selectedProvider } = providerQuerySchema.parse(request.query);
    return rpc.listExternalSessions({ workspaceId, ...(selectedProvider ? { provider: selectedProvider } : {}) });
  });

  app.post("/api/workspaces/:id/import", async (request, reply) => {
    const { id: workspaceId } = request.params as { id: string };
    const input = importSchema.parse(request.body);
    const result = await rpc.importExternalSessions({ workspaceId, ...input });
    return reply.code(201).send(result);
  });

  app.post("/api/workspaces/:id/nodes", async (request, reply) => {
    const { id: workspaceId } = request.params as { id: string };
    const input = createNodeSchema.parse(request.body);
    const node = await rpc.createNode({ workspaceId, ...input });
    return reply.code(201).send({ node });
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/stop", async (request) => {
    const { id: workspaceId, nodeId } = request.params as { id: string; nodeId: string };
    return { node: await rpc.stopNode({ workspaceId, nodeId }) };
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/archive", async (request) => {
    const { id: workspaceId, nodeId } = request.params as { id: string; nodeId: string };
    const { archived } = archiveSchema.parse(request.body);
    return { node: await rpc.setNodeArchived({ workspaceId, nodeId, archived }) };
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/messages", async (request) => {
    const { id: workspaceId, nodeId } = request.params as { id: string; nodeId: string };
    const { message } = messageSchema.parse(request.body);
    return { node: await rpc.sendNodeMessage({ workspaceId, nodeId, message }) };
  });

  app.patch("/api/workspaces/:id/nodes/:nodeId/title", async (request) => {
    const { id: workspaceId, nodeId } = request.params as { id: string; nodeId: string };
    const { title } = renameSchema.parse(request.body);
    return { node: await rpc.renameNode({ workspaceId, nodeId, title }) };
  });

  app.get("/api/workspaces/:id/events", async (request) => {
    const { id: workspaceId } = request.params as { id: string };
    const { after } = eventsQuerySchema.parse(request.query);
    const sequence = after ? Number(after) : 0;
    if (!Number.isSafeInteger(sequence)) {
      throw Object.assign(new Error("after must be a safe integer"), { type: "invalid_input" });
    }
    return rpc.getEvents({ workspaceId, after: sequence });
  });

  app.get("/ws", { websocket: true }, (socket) => {
    let stopped = false;
    const iterator = rpc.events.subscribe("updated")[Symbol.asyncIterator]();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      void iterator.return?.().catch(() => undefined);
    };
    void (async () => {
      try {
        while (!stopped) {
          const next = await iterator.next();
          if (next.done || stopped) break;
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(next.value.data.event));
        }
      } catch {
        // The browser reconnects and backfills missed events from the RPC history.
      } finally {
        stop();
      }
    })();
    socket.on("close", stop);
    socket.on("error", stop);
  });
}
