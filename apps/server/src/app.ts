import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import type {
  CreateWorkspaceInput,
  GoalBriefInput,
  HumanInputAnswerInput,
  ImportExternalSessionsInput,
} from "@step-workspace/contracts";
import { WorkspaceError, invalidInput } from "./errors.ts";
import {
  listExternalSessions,
  readExternalSession,
  type ExternalSessionStoreOptions,
} from "./external-sessions.ts";
import { InMemoryWorkspaceRepository } from "./repository.ts";
import { WorkspaceRuntime, type AgentRunner } from "./runtime.ts";
import { SimulatedAgentRunner } from "./simulated-agent-runner.ts";
import { MainAgentRunner } from "./main-agent-runner.ts";
import {
  HarnessRegistry,
  OpenCodeAdapter,
  createStepCodeHarness,
  type HarnessAdapter,
  type OpenCodePermissionMode,
} from "@step-workspace/harness";
import { SimpleSessionRuntime } from "./simple-session-runtime.ts";

const autonomyLevel = z.enum(["conservative", "balanced", "autonomous"]);
const policySchema = z.object({
  maxConcurrency: z.number().int().positive(),
  maxTasks: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  allowedRoots: z.array(z.string().min(1)),
  requireApprovalForHighRisk: z.boolean(),
  allowExternalNetwork: z.boolean(),
}).partial();

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1),
  rootPath: z.string().trim().min(1),
  autonomyLevel: autonomyLevel.optional(),
  policy: policySchema.optional(),
});

const goalSchema = z.object({
  objective: z.string().trim().min(1),
  successCriteria: z.array(z.string()).optional(),
  nonGoals: z.array(z.string()).optional(),
  constraints: z.array(z.string()).optional(),
  acceptance: z.array(z.string()).optional(),
});

const answerSchema = z.object({
  optionId: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  confirmed: z.boolean().optional(),
}).refine((value) => value.optionId !== undefined || value.text !== undefined || value.confirmed !== undefined, {
  message: "An option, text answer, or confirmation is required",
});

const eventsQuerySchema = z.object({
  after: z.string().regex(/^\d+$/).optional(),
});

const createNodeSchema = z.object({
  prompt: z.string().trim().min(1),
  parentNodeId: z.string().min(1).optional(),
});

const sendNodeMessageSchema = z.object({
  message: z.string().trim().min(1),
});

const renameNodeSchema = z.object({
  title: z.string().trim().min(1).max(80),
});

const archiveNodeSchema = z.object({
  archived: z.boolean(),
});

const externalSessionProvider = z.enum(["claude-code", "opencode"]);
const externalSessionsQuerySchema = z.object({
  provider: externalSessionProvider.optional(),
});
const importSessionsSchema = z.object({
  sessions: z.array(z.object({
    provider: externalSessionProvider,
    id: z.string().trim().min(1),
  })).min(1).max(50),
});

function normalizeWorkspaceRoot(rootPath: string): string {
  const expanded = rootPath.startsWith("~/") ? join(homedir(), rootPath.slice(2)) : rootPath;
  if (!isAbsolute(expanded)) throw invalidInput("Workspace root must be an absolute path");
  return expanded;
}

export function resolveStepCodeBinary(): string {
  const configured = process.env.STEPCODE_BINARY?.trim();
  if (configured) {
    return configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  }
  const localBinary = join(homedir(), ".stepcode", "bin", process.platform === "win32" ? "step.exe" : "step");
  return existsSync(localBinary) ? localBinary : "step";
}

function envDuration(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export interface CreateAppOptions {
  runner?: AgentRunner;
  harnesses?: HarnessAdapter[];
  dataFile?: string;
  logger?: boolean;
  externalSessions?: ExternalSessionStoreOptions;
}

/** Engines this host can run; `WORKSPACE_HARNESS` picks the default for new sessions. */
export function createHarnessRegistry(env: NodeJS.ProcessEnv = process.env): HarnessRegistry {
  const selected = (env.WORKSPACE_HARNESS ?? "stepcode").trim();
  if (selected !== "stepcode" && selected !== "opencode") {
    throw new Error(`Unknown WORKSPACE_HARNESS "${selected}" (expected stepcode or opencode)`);
  }
  const openCodeModel = env.OPENCODE_MODEL?.trim();
  const [providerID, modelID] = openCodeModel ? openCodeModel.split("/", 2) : [];
  const permissionMode: OpenCodePermissionMode = env.OPENCODE_PERMISSION_MODE === "deny" ? "deny" : "allow";
  const adapters: Record<"stepcode" | "opencode", HarnessAdapter> = {
    stepcode: createStepCodeHarness({
      executable: resolveStepCodeBinary(),
      commandTimeoutMs: 120_000,
      startupTimeoutMs: 15_000,
      shutdownTimeoutMs: 5_000,
    }),
    opencode: new OpenCodeAdapter({
      ...(env.OPENCODE_SERVER_URL?.trim() ? { serverUrl: env.OPENCODE_SERVER_URL.trim() } : {}),
      ...(providerID && modelID ? { model: { providerID, modelID } } : {}),
      permissionMode,
    }),
  };
  return new HarnessRegistry([adapters[selected], ...Object.values(adapters).filter((adapter) => adapter.id !== selected)]);
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cors, { origin: true });
  await app.register(websocket);

  const defaultDataFile = join(homedir(), ".step-workspace", "workspaces.json");
  const repository = new InMemoryWorkspaceRepository(
    options.dataFile ?? (process.env.NODE_ENV === "test" ? undefined : defaultDataFile),
  );
  const harnesses = options.harnesses ? new HarnessRegistry(options.harnesses) : createHarnessRegistry();
  const runTimeoutMs = envDuration("WORKSPACE_RUN_TIMEOUT_MS", 30 * 60_000);
  app.log.info({
    defaultHarness: harnesses.default.id,
    harnesses: harnesses.list().map((adapter) => adapter.id),
    stepcodeBinary: resolveStepCodeBinary(),
    runIdleTimeoutMs: runTimeoutMs,
  }, "Harness runtime configured");
  const simpleRuntime = new SimpleSessionRuntime(repository, harnesses, { runTimeoutMs });
  const externalSessionOptions = options.externalSessions ?? {};
  let activeRunner: AgentRunner;
  const runtime = new WorkspaceRuntime(repository, {
    run: async (id) => activeRunner.run(id),
    resume: async (id) => activeRunner.resume(id),
    resumeAfterHumanInput: async (id, requestId) => activeRunner.resumeAfterHumanInput(id, requestId),
  });
  const agentMode = process.env.WORKSPACE_AGENT_MODE ?? (process.env.NODE_ENV === "test" ? "simulated" : "stepcode");
  activeRunner = options.runner ?? (agentMode === "simulated"
    ? new SimulatedAgentRunner(runtime)
    : new MainAgentRunner(runtime, {
        harness: harnesses.get("stepcode"),
        ...(process.env.WORKSPACE_MAIN_MODEL ? { mainModel: process.env.WORKSPACE_MAIN_MODEL } : {}),
        ...(process.env.WORKSPACE_CHILD_MODEL ? { childModel: process.env.WORKSPACE_CHILD_MODEL } : {}),
        runTimeoutMs,
      }));

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof WorkspaceError) {
      return reply.code(error.statusCode).send({
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
    }
    if (error instanceof z.ZodError) {
      return reply.code(400).send({
        code: "invalid_input",
        message: "Request validation failed",
        details: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
      });
    }
    app.log.error(error);
    return reply.code(500).send({ code: "internal_error", message: error instanceof Error ? error.message : "Unknown error" });
  });

  app.get("/api/workspaces", async () => ({ workspaces: runtime.listWorkspaces() }));

  app.post("/api/workspaces", async (request, reply) => {
    const input = createWorkspaceSchema.parse(request.body) as CreateWorkspaceInput;
    const workspace = runtime.createWorkspace({ ...input, rootPath: normalizeWorkspaceRoot(input.rootPath) });
    return reply.code(201).send({ workspace });
  });

  app.get("/api/workspaces/:id", async (request) => {
    const { id } = request.params as { id: string };
    return { workspace: runtime.getView(id) };
  });

  app.get("/api/workspaces/:id/external-sessions", async (request) => {
    const { id } = request.params as { id: string };
    const { provider } = externalSessionsQuerySchema.parse(request.query);
    const view = runtime.getView(id);
    const sessions = await listExternalSessions(view.workspace.rootPath, {
      ...externalSessionOptions,
      ...(provider ? { provider } : {}),
    });
    return { sessions };
  });

  app.post("/api/workspaces/:id/import", async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = importSessionsSchema.parse(request.body) as ImportExternalSessionsInput;
    const view = runtime.getView(id);
    const imported = [];
    for (const item of input.sessions) {
      imported.push(await readExternalSession(
        item.provider,
        item.id,
        view.workspace.rootPath,
        externalSessionOptions,
      ));
    }
    const result = simpleRuntime.importNodes(id, imported.map((session) => ({
      title: session.title,
      prompt: session.prompt,
      summary: session.summary,
      messages: session.messages,
      origin: session.origin,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    })));
    return reply.code(201).send(result);
  });

  app.post("/api/workspaces/:id/nodes", async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = createNodeSchema.parse(request.body);
    const node = simpleRuntime.createNode(id, input.prompt, input.parentNodeId);
    return reply.code(201).send({ node });
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/stop", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    return { node: simpleRuntime.stopNode(id, nodeId) };
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/archive", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    const input = archiveNodeSchema.parse(request.body);
    return { node: simpleRuntime.setArchived(id, nodeId, input.archived) };
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/messages", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    const input = sendNodeMessageSchema.parse(request.body);
    return { node: await simpleRuntime.sendMessage(id, nodeId, input.message) };
  });

  app.patch("/api/workspaces/:id/nodes/:nodeId/title", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    const input = renameNodeSchema.parse(request.body);
    return { node: simpleRuntime.renameNode(id, nodeId, input.title) };
  });

  app.post("/api/workspaces/:id/goal", async (request) => {
    const { id } = request.params as { id: string };
    const input = goalSchema.parse(request.body) as GoalBriefInput;
    return { workspace: runtime.setGoal(id, input) };
  });

  app.post("/api/workspaces/:id/run", async (request) => {
    const { id } = request.params as { id: string };
    return runtime.run(id);
  });

  app.post("/api/workspaces/:id/pause", async (request) => {
    const { id } = request.params as { id: string };
    return { workspace: runtime.pause(id) };
  });

  app.post("/api/workspaces/:id/resume", async (request) => {
    const { id } = request.params as { id: string };
    return { workspace: await runtime.resume(id) };
  });

  app.post("/api/workspaces/:id/reset", async (request) => {
    const { id } = request.params as { id: string };
    return { workspace: runtime.reset(id) };
  });

  app.post("/api/workspaces/:id/human-inputs/:requestId/answer", async (request) => {
    const { id, requestId } = request.params as { id: string; requestId: string };
    const input = answerSchema.parse(request.body) as HumanInputAnswerInput;
    return { workspace: await runtime.answerHumanInput(id, requestId, input) };
  });

  app.get("/api/workspaces/:id/events", async (request) => {
    const { id } = request.params as { id: string };
    const { after } = eventsQuerySchema.parse(request.query);
    const sequence = after ? Number(after) : 0;
    if (!Number.isSafeInteger(sequence)) throw invalidInput("after must be a safe integer");
    const events = runtime.getEvents(id, sequence);
    return { events, lastSequence: runtime.getView(id).lastEventSequence };
  });

  app.get("/ws", { websocket: true }, (socket) => {
    const unsubscribe = repository.subscribe((event) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    });
    socket.on("close", unsubscribe);
    socket.on("error", unsubscribe);
  });

  return app;
}
