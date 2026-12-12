import type {
  CanvasNode,
  CreateCanvasNodeInput,
  CreateWorkspaceInput,
  EventHistoryResponse,
  ExternalSessionProvider,
  ExternalSessionsResponse,
  HarnessesResponse,
  HumanInputAnswerInput,
  ImportExternalSessionsInput,
  ImportExternalSessionsResponse,
  ModelRef,
  ModelsResponse,
  WorkspaceListResponse,
  WorkspaceResponse,
} from "@step-workspace/contracts";
import { withBase } from "../shared/basePath";

export class ApiRequestError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ApiRequestError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(withBase(path), {
    ...init,
    headers: { ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }), ...init?.headers },
  });
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    let code = "http_error";
    try {
      const body = (await response.json()) as { message?: string; code?: string };
      message = body.message ?? message;
      code = body.code ?? code;
    } catch {
      // Keep the HTTP fallback when the server does not return JSON.
    }
    throw new ApiRequestError(code, message);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

const post = <T,>(path: string, body?: unknown) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });

export const api = {
  listWorkspaces: () => request<WorkspaceListResponse>("/api/workspaces"),
  createWorkspace: (input: CreateWorkspaceInput) =>
    post<WorkspaceResponse>("/api/workspaces", input),
  getWorkspace: (id: string) => request<WorkspaceResponse>(`/api/workspaces/${id}`),
  createNode: (id: string, input: CreateCanvasNodeInput) =>
    post<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes`, input),
  listModels: () => request<ModelsResponse>("/api/models"),
  listHarnesses: () => request<HarnessesResponse>("/api/harnesses"),
  setNodeModel: (id: string, nodeId: string, model: ModelRef) =>
    post<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes/${nodeId}/model`, model),
  clearNodeModel: (id: string, nodeId: string) =>
    request<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes/${nodeId}/model`, { method: "DELETE" }),
  stopNode: (id: string, nodeId: string) =>
    post<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes/${nodeId}/stop`),
  setNodeArchived: (id: string, nodeId: string, archived: boolean) =>
    post<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes/${nodeId}/archive`, { archived }),
  renameNode: (id: string, nodeId: string, title: string) =>
    request<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes/${nodeId}/title`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  sendNodeMessage: (id: string, nodeId: string, message: string) =>
    post<{ node: CanvasNode }>(`/api/workspaces/${id}/nodes/${nodeId}/messages`, { message }),
  answerApproval: (id: string, requestId: string, answer: HumanInputAnswerInput) =>
    post<WorkspaceResponse>(`/api/workspaces/${id}/approvals/${requestId}/answer`, answer),
  getEvents: (id: string, after: number) =>
    request<EventHistoryResponse>(`/api/workspaces/${id}/events?after=${after}`),
  listExternalSessions: (id: string, provider?: ExternalSessionProvider) =>
    request<ExternalSessionsResponse>(
      `/api/workspaces/${id}/external-sessions${provider ? `?provider=${provider}` : ""}`,
    ),
  importExternalSessions: (id: string, input: ImportExternalSessionsInput) =>
    post<ImportExternalSessionsResponse>(`/api/workspaces/${id}/import`, input),
};
