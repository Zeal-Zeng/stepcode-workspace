import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { fileURLToPath } from "node:url";
import type { OpencodeWorkspaceRpc } from "@step-workspace/opencode-plugin/client";
import { z } from "zod";
import type {
  CreateWorkspaceInput,
  GoalBriefInput,
  HumanInputAnswerInput,
  ImportExternalSessionsInput,
  ModelInfo,
  ModelRef,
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
import { registerOpencodeRoutes } from "./opencode-routes.ts";
import { ModelCatalog } from "./models.ts";
import { createOpenCodeSessionStore } from "./opencode-session-store.ts";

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

const approvalAnswerSchema = z.object({
  optionId: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  confirmed: z.boolean().optional(),
  cancelled: z.boolean().optional(),
}).refine((value) => value.optionId !== undefined || value.text !== undefined || value.confirmed !== undefined || value.cancelled !== undefined, {
  message: "An option, text answer, confirmation, or cancellation is required",
});

const eventsQuerySchema = z.object({
  after: z.string().regex(/^\d+$/).optional(),
});

const modelRefSchema = z.object({
  provider: z.string().trim().min(1),
  modelId: z.string().trim().min(1),
});

const createNodeSchema = z.object({
  prompt: z.string().trim().min(1),
  parentNodeId: z.string().min(1).optional(),
  model: modelRefSchema.optional(),
  harness: z.enum(["stepcode", "opencode"]).optional(),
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
  opencodeWorkspace?: OpencodeWorkspaceRpc;
}

/** Engines this host can run; `WORKSPACE_HARNESS` picks the default for new sessions. */
export function createHarnessRegistry(env: NodeJS.ProcessEnv = process.env): HarnessRegistry {
  const selected = (env.WORKSPACE_HARNESS ?? "stepcode").trim();
  if (selected !== "stepcode" && selected !== "opencode") {
    throw new Error(`Unknown WORKSPACE_HARNESS "${selected}" (expected stepcode or opencode)`);
  }
  const openCodeModel = env.OPENCODE_MODEL?.trim();
  const [providerID, modelID] = openCodeModel ? openCodeModel.split("/", 2) : [];
  const permissionMode: OpenCodePermissionMode = env.OPENCODE_PERMISSION_MODE === "allow" ? "allow" : "deny";
  const adapters: Record<"stepcode" | "opencode", HarnessAdapter> = {
    stepcode: createStepCodeHarness({
      executable: resolveStepCodeBinary(),
      commandTimeoutMs: 120_000,
      startupTimeoutMs: 15_000,
      shutdownTimeoutMs: 5_000,
      extensionUiTimeoutMs: envDuration("WORKSPACE_APPROVAL_TIMEOUT_MS", 5 * 60_000),
    }),
    opencode: new OpenCodeAdapter({
      ...(env.OPENCODE_SERVER_URL?.trim() ? { serverUrl: env.OPENCODE_SERVER_URL.trim() } : {}),
      ...(providerID && modelID ? { model: { providerID, modelID } } : {}),
      ...(env.OPENCODE_SERVER_PASSWORD ? {
        username: env.OPENCODE_SERVER_USERNAME?.trim() || "opencode",
        password: env.OPENCODE_SERVER_PASSWORD,
      } : {}),
      permissionMode,
    }),
  };
  return new HarnessRegistry([adapters[selected], ...Object.values(adapters).filter((adapter) => adapter.id !== selected)]);
}

async function registerWebApp(app: FastifyInstance): Promise<void> {
  const root = process.env.WORKSPACE_WEB_DIST ?? fileURLToPath(new URL("../../web/dist", import.meta.url));
  if (!existsSync(root)) return;
  await app.register(fastifyStatic, { root, prefix: "/" });
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cors, { origin: true });
  await app.register(websocket);

  const defaultDataFile = join(homedir(), ".step-workspace", "workspaces.sqlite");
  const repository = new InMemoryWorkspaceRepository(
    options.dataFile ?? (process.env.NODE_ENV === "test" ? undefined : defaultDataFile),
  );
  app.addHook("onClose", async () => repository.close());
  const harnesses = options.harnesses ? new HarnessRegistry(options.harnesses) : createHarnessRegistry();
  const modelCatalog = new ModelCatalog({ executable: resolveStepCodeBinary() });

  /**
   * Fail fast on model ids the engine does not advertise. A catalog failure means
   * the engine is unreachable, so the request is let through and the run reports it;
   * providers absent from the catalog (other harnesses) are not constrained by it.
   */
  const assertKnownModel = async (model: ModelRef | undefined) => {
    if (!model) return;
    let models: ModelInfo[];
    try {
      models = await modelCatalog.list();
    } catch (error) {
      app.log.warn({ err: error }, "Skipping model validation: catalog unavailable");
      return;
    }
    const providerModels = models.filter((entry) => entry.provider === model.provider);
    if (providerModels.length > 0 && !providerModels.some((entry) => entry.id === model.modelId)) {
      throw invalidInput(`Unknown model ${model.provider}/${model.modelId}`);
    }
  };
  const runTimeoutMs = envDuration("WORKSPACE_RUN_TIMEOUT_MS", 30 * 60_000);
  app.log.info({
    defaultHarness: harnesses.default.id,
    harnesses: harnesses.list().map((adapter) => adapter.id),
    stepcodeBinary: resolveStepCodeBinary(),
    runIdleTimeoutMs: runTimeoutMs,
  }, "Harness runtime configured");
  const approvalTimeoutMs = envDuration("WORKSPACE_APPROVAL_TIMEOUT_MS", 5 * 60_000);
  const simpleRuntime = new SimpleSessionRuntime(repository, harnesses, { runTimeoutMs, approvalTimeoutMs });
  const opencodeServerUrl = process.env.OPENCODE_SERVER_URL?.trim();
  const externalSessionOptions: ExternalSessionStoreOptions = {
    ...options.externalSessions,
    ...(opencodeServerUrl && !options.externalSessions?.opencodeStore
      ? {
          opencodeStore: createOpenCodeSessionStore({
            serverUrl: opencodeServerUrl,
            ...(process.env.OPENCODE_SERVER_PASSWORD ? {
              username: process.env.OPENCODE_SERVER_USERNAME?.trim() || "opencode",
              password: process.env.OPENCODE_SERVER_PASSWORD,
            } : {}),
            ...(options.externalSessions?.maxSessions !== undefined ? { maxSessions: options.externalSessions.maxSessions } : {}),
            ...(options.externalSessions?.maxMessages !== undefined ? { maxMessages: options.externalSessions.maxMessages } : {}),
          }),
        }
      : {}),
  };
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
    if (typeof error === "object" && error !== null && "type" in error && "message" in error
      && typeof error.type === "string" && typeof error.message === "string"
      && ["not_found", "invalid_input", "conflict", "version_conflict"].includes(error.type)) {
      const status = error.type === "not_found" ? 404 : error.type === "invalid_input" ? 400 : 409;
      return reply.code(status).send({ code: error.type, message: error.message });
    }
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

  if (options.opencodeWorkspace) {
    await registerOpencodeRoutes(app, options.opencodeWorkspace);
    await registerWebApp(app);
    return app;
  }

  app.get("/api/workspaces", async () => ({ workspaces: runtime.listWorkspaces() }));

  app.get("/api/models", async () => {
    try {
      return { models: await modelCatalog.list() };
    } catch (error) {
      app.log.warn({ err: error }, "Model catalog unavailable");
      return { models: [] };
    }
  });

  app.get("/api/harnesses", async () => ({
    harnesses: harnesses.list().map((adapter) => ({ id: adapter.id, name: adapter.name })),
  }));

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
    const view = runtime.getView(id);
    const parent = input.parentNodeId ? view.canvasNodes.find((node) => node.id === input.parentNodeId) : undefined;
    const selectedHarness = input.harness ?? parent?.harness ?? harnesses.default.id;
    if (selectedHarness === "stepcode") await assertKnownModel(input.model);
    const node = simpleRuntime.createNode(id, input.prompt, input.parentNodeId, input.model, input.harness);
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

  app.post("/api/workspaces/:id/nodes/:nodeId/model", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    const input = modelRefSchema.parse(request.body);
    await assertKnownModel(input);
    return { node: await simpleRuntime.setNodeModel(id, nodeId, input) };
  });

  app.delete("/api/workspaces/:id/nodes/:nodeId/model", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    return { node: await simpleRuntime.setNodeModel(id, nodeId, null) };
  });

  app.post("/api/workspaces/:id/nodes/:nodeId/messages", async (request) => {
    const { id, nodeId } = request.params as { id: string; nodeId: string };
    const input = sendNodeMessageSchema.parse(request.body);
    const started = await simpleRuntime.startMessage(id, nodeId, input.message);
    started.done.catch((error: unknown) => {
      request.log.error({ err: error, nodeId }, "session turn failed");
    });
    return { node: started.node };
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

  app.post("/api/workspaces/:id/approvals/:requestId/answer", async (request) => {
    const { id, requestId } = request.params as { id: string; requestId: string };
    const input = approvalAnswerSchema.parse(request.body) as HumanInputAnswerInput;
    return { workspace: await simpleRuntime.answerApproval(id, requestId, input) };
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

  await registerWebApp(app);
  return app;
}
