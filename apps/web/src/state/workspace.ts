import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CanvasNode,
  CreateWorkspaceInput,
  ExternalSessionProvider,
  HarnessId,
  HarnessInfo,
  HumanInputAnswerInput,
  ImportExternalSessionsInput,
  ModelInfo,
  ModelRef,
  WorkspaceEvent,
  WorkspaceListResponse,
  WorkspaceView,
} from "@step-workspace/contracts";
import { api, ApiRequestError } from "../api/client";
import { withBase } from "../shared/basePath";
import { applyNode, emptyEventState, mergeEvents, nodeFromEvent, type EventState } from "./events";

export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";
export type WorkspaceSummary = WorkspaceListResponse["workspaces"][number];

const NOTICE_MS = 3500;
const REFRESH_DEBOUNCE_MS = 300;

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function parseEvent(raw: unknown): WorkspaceEvent | null {
  const parsed: unknown = JSON.parse(String(raw));
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = "event" in parsed ? parsed.event : parsed;
  if (typeof candidate !== "object" || candidate === null) return null;
  if (!("workspaceId" in candidate) || !("sequence" in candidate) || !("type" in candidate)) return null;
  // Shape fields checked above; the Host is the sole producer of this protocol.
  const event = candidate as WorkspaceEvent;
  return event;
}

export function useWorkspace() {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<WorkspaceView | null>(null);
  const [eventState, setEventState] = useState<EventState>(emptyEventState);
  const [connection, setConnection] = useState<ConnectionState>("offline");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  const sequenceRef = useRef(0);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const select = useCallback((id: string | null) => {
    selectedRef.current = id;
    setSelectedId(id);
  }, []);

  const loadWorkspaces = useCallback(async (preferredId?: string) => {
    try {
      const response = await api.listWorkspaces();
      setWorkspaces(response.workspaces);
      const available = new Set(response.workspaces.map((workspace) => workspace.id));
      const nextId = [preferredId, selectedRef.current].find((id) => id && available.has(id))
        ?? response.workspaces[0]?.id
        ?? null;
      select(nextId);
      if (!nextId) {
        setView(null);
        setLoading(false);
      }
      setError(null);
    } catch (cause) {
      setError(messageOf(cause, "无法加载 Workspace 列表"));
      setLoading(false);
    }
  }, [select]);

  const applyView = useCallback((next: WorkspaceView) => {
    if (selectedRef.current !== next.workspace.id) return;
    setView(next);
    sequenceRef.current = Math.max(sequenceRef.current, next.lastEventSequence);
    setWorkspaces((current) => current.map((workspace) => workspace.id === next.workspace.id
      ? { ...workspace, status: next.workspace.status, updatedAt: next.workspace.updatedAt }
      : workspace));
  }, []);

  const refresh = useCallback(async (id: string) => {
    try {
      applyView((await api.getWorkspace(id)).workspace);
      setError(null);
    } catch (cause) {
      if (!(cause instanceof ApiRequestError && cause.code === "not_found")) throw cause;
      setNotice("原 Workspace 已不存在，已刷新列表");
      select(null);
      await loadWorkspaces();
    }
  }, [applyView, loadWorkspaces, select]);

  const upsertNode = useCallback((node: CanvasNode) => {
    setView((current) => (current ? applyNode(current, node) : current));
  }, []);

  useEffect(() => { void loadWorkspaces(); }, [loadWorkspaces]);

  // Snapshot + event history whenever the selected workspace changes.
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    setLoading(true);
    setView(null);
    setEventState(emptyEventState);
    sequenceRef.current = 0;
    void (async () => {
      try {
        await refresh(selectedId);
        const history = await api.getEvents(selectedId, 0).catch(() => null);
        if (active && history) setEventState(mergeEvents(emptyEventState, history.events, true));
      } catch (cause) {
        if (active) setError(messageOf(cause, "无法加载 Workspace"));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [selectedId, refresh]);

  // Live events: node events carry full snapshots; anything else triggers a debounced refetch.
  useEffect(() => {
    if (!selectedId) return;
    let stopped = false;
    let attempt = 0;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleRefresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => { void refresh(selectedId).catch(() => undefined); }, REFRESH_DEBOUNCE_MS);
    };

    const ingest = (events: WorkspaceEvent[], backfill: boolean) => {
      let needsRefresh = false;
      for (const event of events) {
        const node = nodeFromEvent(event);
        if (node) upsertNode(node);
        else needsRefresh = true;
        sequenceRef.current = Math.max(sequenceRef.current, event.sequence);
      }
      setEventState((current) => mergeEvents(current, events, backfill));
      if (needsRefresh) scheduleRefresh();
    };

    const backfill = async () => {
      try {
        const history = await api.getEvents(selectedId, sequenceRef.current);
        if (!stopped) ingest(history.events, true);
      } catch {
        // The next reconnect retries from the same sequence.
      }
    };

    const connect = () => {
      if (stopped) return;
      setConnection(attempt === 0 ? "connecting" : "reconnecting");
      socket = new WebSocket(
        `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${withBase("ws")}`,
      );
      socket.onopen = () => {
        attempt = 0;
        setConnection("live");
        void backfill();
      };
      socket.onmessage = (message) => {
        let event: WorkspaceEvent | null;
        try {
          event = parseEvent(message.data);
        } catch {
          event = null;
        }
        if (!event) {
          setNotice("收到无法解析的实时事件，已保留当前快照");
          return;
        }
        if (event.workspaceId !== selectedId) return;
        if (event.sequence > sequenceRef.current + 1) void backfill();
        ingest([event], false);
      };
      socket.onclose = () => {
        if (stopped) return;
        attempt += 1;
        setConnection("reconnecting");
        reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** (attempt - 1), 15000));
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearTimeout(refreshTimer);
      socket?.close();
      setConnection("offline");
    };
  }, [selectedId, refresh, upsertNode]);

  /** Serialize user mutations; returns null on failure after surfacing the error. */
  const mutate = useCallback(async <T,>(action: (workspaceId: string) => Promise<T>, failure: string, success?: string): Promise<T | null> => {
    const workspaceId = selectedRef.current;
    if (!workspaceId || pending) return null;
    setPending(true);
    setError(null);
    try {
      const result = await action(workspaceId);
      if (success) setNotice(success);
      return result;
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.code === "not_found") await refresh(workspaceId).catch(() => undefined);
      else setError(messageOf(cause, failure));
      return null;
    } finally {
      setPending(false);
    }
  }, [pending, refresh]);

  const createWorkspace = useCallback(async (input: CreateWorkspaceInput) => {
    const response = await api.createWorkspace(input);
    await loadWorkspaces(response.workspace.workspace.id);
    setNotice(`Workspace「${input.name}」已创建`);
  }, [loadWorkspaces]);

  const createNode = useCallback(async (prompt: string, parentNodeId?: string, model?: ModelRef, harness?: HarnessId) => {
    const response = await mutate(
      (id) => api.createNode(id, {
        prompt,
        ...(parentNodeId ? { parentNodeId } : {}),
        ...(model ? { model } : {}),
        ...(harness ? { harness } : {}),
      }),
      "创建会话失败",
      parentNodeId ? "子会话已创建" : "会话已创建",
    );
    if (response) upsertNode(response.node);
    return response?.node ?? null;
  }, [mutate, upsertNode]);

  const setNodeModel = useCallback(async (nodeId: string, model: ModelRef) => {
    const response = await mutate(
      (id) => api.setNodeModel(id, nodeId, model),
      "切换模型失败",
      `模型已切换为 ${model.modelId}`,
    );
    if (response) upsertNode(response.node);
    return response !== null;
  }, [mutate, upsertNode]);

  const clearNodeModel = useCallback(async (nodeId: string) => {
    const response = await mutate(
      (id) => api.clearNodeModel(id, nodeId),
      "恢复默认模型失败",
      "已恢复默认模型",
    );
    if (response) upsertNode(response.node);
    return response !== null;
  }, [mutate, upsertNode]);

  const listModels = useCallback(async (): Promise<ModelInfo[]> => {
    const response = await api.listModels();
    return response.models;
  }, []);

  const listHarnesses = useCallback(async (): Promise<HarnessInfo[]> => {
    const response = await api.listHarnesses();
    return response.harnesses;
  }, []);

  const stopNode = useCallback(async (nodeId: string) => {
    const response = await mutate((id) => api.stopNode(id, nodeId), "停止会话失败", "会话已停止");
    if (response) upsertNode(response.node);
  }, [mutate, upsertNode]);

  const setNodeArchived = useCallback(async (nodeId: string, archived: boolean) => {
    const response = await mutate(
      (id) => api.setNodeArchived(id, nodeId, archived),
      archived ? "归档失败" : "恢复失败",
      archived ? "已归档，可在顶栏「已归档」中查看" : "已恢复到画布",
    );
    if (response) upsertNode(response.node);
  }, [mutate, upsertNode]);

  const renameNode = useCallback(async (nodeId: string, title: string) => {
    const response = await mutate(
      (id) => api.renameNode(id, nodeId, title),
      "修改标题失败",
      "标题已更新",
    );
    if (response) upsertNode(response.node);
    return response !== null;
  }, [mutate, upsertNode]);

  const sendNodeMessage = useCallback(async (nodeId: string, message: string) => {
    const response = await mutate((id) => api.sendNodeMessage(id, nodeId, message), "发送消息失败");
    if (response) upsertNode(response.node);
    return response !== null;
  }, [mutate, upsertNode]);

  const answerApproval = useCallback(async (requestId: string, answer: HumanInputAnswerInput) => {
    const response = await mutate(
      (id) => api.answerApproval(id, requestId, answer),
      "回答审批失败",
    );
    if (response) applyView(response.workspace);
    return response !== null;
  }, [applyView, mutate]);

  const listExternalSessions = useCallback(async (provider?: ExternalSessionProvider) => {
    const id = selectedRef.current;
    if (!id) return [];
    const response = await api.listExternalSessions(id, provider);
    return response.sessions;
  }, []);

  const importExternalSessions = useCallback(async (input: ImportExternalSessionsInput) => {
    const response = await mutate(
      (id) => api.importExternalSessions(id, input),
      "导入外部会话失败",
    );
    if (!response) return null;
    for (const node of response.nodes) upsertNode(node);
    if (response.nodes.length > 0) {
      setNotice(`已导入 ${response.nodes.length} 个会话${response.skipped > 0 ? `，跳过 ${response.skipped} 个重复会话` : ""}`);
    } else if (response.skipped > 0) {
      setNotice("所选会话已导入过，未重复创建");
    }
    return response;
  }, [mutate, upsertNode]);

  const manualRefresh = useCallback(async () => {
    const id = selectedRef.current;
    if (!id) return;
    setRefreshing(true);
    try {
      await refresh(id);
    } catch (cause) {
      setError(messageOf(cause, "刷新失败"));
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const reload = useCallback(async () => {
    setLoading(true);
    await loadWorkspaces();
  }, [loadWorkspaces]);

  return {
    workspaces, selectedId, view, eventState, connection, loading, refreshing, error, pending, notice,
    setNotice, setError, selectWorkspace: select, createWorkspace, createNode, stopNode, setNodeArchived, renameNode, sendNodeMessage,
    setNodeModel, clearNodeModel, listModels, listHarnesses, answerApproval,
    listExternalSessions, importExternalSessions,
    refresh: manualRefresh, reload,
  };
}
