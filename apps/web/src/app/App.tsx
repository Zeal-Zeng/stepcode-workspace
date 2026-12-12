import { useCallback, useEffect, useMemo, useState } from "react";
import type { CanvasNode, CreateWorkspaceInput, HarnessId, HarnessInfo, ModelInfo, ModelRef } from "@step-workspace/contracts";
import { useWorkspace } from "../state/workspace";
import { describeEvent } from "../state/events";
import { connectionLabels, formatTime, isActive, workspaceStatusLabels } from "../shared/labels";
import { SimpleWorkspaceRail } from "../features/workspace/SimpleWorkspaceRail";
import { CreateWorkspaceModal } from "../features/workspace/CreateWorkspaceModal";
import { SessionCanvas } from "../features/canvas/SessionCanvas";
import { archivedIds } from "../features/canvas/sessionCanvasModel";
import { SessionInspector } from "../features/inspector/SessionInspector";
import { ApprovalPanel } from "../features/approvals/ApprovalPanel";
import { NewSessionModal } from "../features/session/NewSessionModal";
import { ImportSessionsModal } from "../features/import/ImportSessionsModal";

export function App() {
  const workspace = useWorkspace();
  const { view, selectedId, workspaces, eventState, connection, pending } = workspace;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [workspacePending, setWorkspacePending] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [sessionModal, setSessionModal] = useState<{ parent: CanvasNode | null } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);

  useEffect(() => {
    let active = true;
    workspace.listModels().then((result) => {
      if (active) setModels(result);
    }).catch(() => undefined);
    workspace.listHarnesses().then((result) => {
      if (active) setHarnesses(result);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [workspace.listModels, workspace.listHarnesses]);

  useEffect(() => {
    setSelectedNodeId(null);
    setSessionModal(null);
    setImportOpen(false);
    setShowArchived(false);
  }, [selectedId]);

  const nodes = useMemo(() => view?.canvasNodes ?? [], [view]);
  const archived = useMemo(() => archivedIds(nodes), [nodes]);
  const canvasNodes = useMemo(
    () => (showArchived ? nodes : nodes.filter((node) => !archived.has(node.id))),
    [nodes, archived, showArchived],
  );
  const activeCount = nodes.length - archived.size;
  const hiddenCount = showArchived ? 0 : archived.size;
  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? null;
  const pendingApprovals = useMemo(
    () => (view?.humanInputs ?? []).filter((request) => request.kind === "tool_approval" && request.status === "pending"),
    [view],
  );
  const inspectorOpen = selectedNode !== null;
  const runningCount = nodes.filter((node) => isActive(node.status)).length;
  const selectedWorkspace = workspaces.find((item) => item.id === selectedId);
  const latestEvent = eventState.events.at(-1);
  const modalOpen = sessionModal !== null || creatingWorkspace || importOpen;

  const clearSelection = useCallback(() => setSelectedNodeId(null), []);
  const openChild = useCallback((parent: CanvasNode) => setSessionModal({ parent }), []);

  useEffect(() => {
    if (modalOpen || !inspectorOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedNodeId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen, inspectorOpen]);

  const createWorkspace = async (input: CreateWorkspaceInput) => {
    setWorkspacePending(true);
    setWorkspaceError(null);
    try {
      await workspace.createWorkspace(input);
      setCreatingWorkspace(false);
    } catch (cause) {
      setWorkspaceError(cause instanceof Error ? cause.message : "创建 Workspace 失败");
    } finally {
      setWorkspacePending(false);
    }
  };

  const createSession = async (prompt: string, model?: ModelRef, harness?: HarnessId) => {
    const node = await workspace.createNode(prompt, sessionModal?.parent?.id, model, harness);
    if (!node) return;
    setSelectedNodeId(node.id);
    setSessionModal(null);
  };

  const openCreateWorkspace = () => {
    setWorkspaceError(null);
    setCreatingWorkspace(true);
  };

  let body;
  if (workspace.loading && !view) {
    body = <div className="center-state"><span className="loader" /><p>正在加载会话画布…</p></div>;
  } else if (workspace.error && !view) {
    body = (
      <div className="center-state">
        <span className="state-icon error">!</span>
        <h2>无法连接 Workspace Host</h2>
        <p>{workspace.error}</p>
        <button className="btn primary" onClick={() => void workspace.reload()}>重试</button>
      </div>
    );
  } else if (!selectedId) {
    body = (
      <div className="center-state">
        <div className="empty-illustration" aria-hidden="true"><span /><span /><span /></div>
        <h2>从一个 Workspace 开始</h2>
        <p>Workspace 绑定一个项目目录。创建后即可新建会话，并从任意会话派生子会话。</p>
        <button className="btn primary" onClick={openCreateWorkspace}>＋ 创建 Workspace</button>
      </div>
    );
  } else {
    body = (
      <SessionCanvas
        nodes={canvasNodes}
        archived={archived}
        hiddenCount={hiddenCount}
        onShowArchived={() => setShowArchived(true)}
        selectedId={selectedNodeId}
        onSelect={setSelectedNodeId}
        onClearSelection={clearSelection}
        onChild={openChild}
        onCreateRoot={() => setSessionModal({ parent: null })}
        onImport={() => setImportOpen(true)}
      />
    );
  }

  const toastError = workspaceError ?? (view ? workspace.error : null);

  return (
    <div className={`app${inspectorOpen ? " inspector-open" : ""}`}>
      <header className="topbar">
        <div className="brand"><span className="brand-mark">S</span><span className="brand-name">Step Workspace</span></div>
        <div className="topbar-title">
          <strong>{selectedWorkspace?.name ?? "未选择 Workspace"}</strong>
          {view && <span className="topbar-sub">{workspaceStatusLabels[view.workspace.status]} · {activeCount} 个会话{runningCount ? ` · ${runningCount} 个运行中` : ""}</span>}
        </div>
        <div className="topbar-actions">
          <span className={`connection conn-${connection}`} title={connectionLabels[connection]}><span className="status-dot" />{connectionLabels[connection]}</span>
          {archived.size > 0 && (
            <button
              className={`btn toggle${showArchived ? " on" : ""}`}
              aria-pressed={showArchived}
              onClick={() => setShowArchived((value) => !value)}
              title={showArchived ? "隐藏已归档的会话" : "在画布上显示已归档的会话"}
            >
              {showArchived ? "隐藏已归档" : "已归档"} · {archived.size}
            </button>
          )}
          <button className="icon-btn" onClick={() => void workspace.refresh()} disabled={!selectedId || workspace.refreshing} aria-label="刷新" title="刷新">
            <span className={workspace.refreshing ? "spin" : undefined}>↻</span>
          </button>
          <button className="btn" disabled={!selectedId || pending} onClick={() => setImportOpen(true)} title="从 Claude Code 或 OpenCode 导入当前目录的会话">
            导入外部会话
          </button>
          <button className="btn primary" disabled={!selectedId || pending} onClick={() => setSessionModal({ parent: null })}>＋ 新建会话</button>
        </div>
      </header>

      <SimpleWorkspaceRail
        workspaces={workspaces}
        selectedId={selectedId}
        onSelect={workspace.selectWorkspace}
        onCreateWorkspace={openCreateWorkspace}
      />

      <main className="workspace">
        {body}
        {latestEvent && (
          <div className="activity" title={latestEvent.type}>
            <time>{formatTime(latestEvent.timestamp)}</time>
            <span>{describeEvent(latestEvent)}</span>
          </div>
        )}
      </main>

      <ApprovalPanel requests={pendingApprovals} pending={pending} onAnswer={workspace.answerApproval} />

      {inspectorOpen && <button className="inspector-scrim" aria-label="关闭详情" onClick={clearSelection} />}
      <SessionInspector
        node={selectedNode}
        nodes={nodes}
        models={models}
        pending={pending}
        open={inspectorOpen}
        onClose={clearSelection}
        onChild={openChild}
        onStop={(node) => void workspace.stopNode(node.id)}
        onArchive={(node, value) => void workspace.setNodeArchived(node.id, value)}
        onSelect={setSelectedNodeId}
        onSend={(node, message) => workspace.sendNodeMessage(node.id, message)}
        onRename={(node, title) => workspace.renameNode(node.id, title)}
        onSetModel={(node, model) => workspace.setNodeModel(node.id, model)}
        onClearModel={(node) => workspace.clearNodeModel(node.id)}
      />

      {sessionModal && (
        <NewSessionModal
          parent={sessionModal.parent}
          pending={pending}
          loadModels={workspace.listModels}
          harnesses={harnesses}
          onCreate={(prompt, model, harness) => void createSession(prompt, model, harness)}
          onClose={() => setSessionModal(null)}
        />
      )}
      {creatingWorkspace && (
        <CreateWorkspaceModal pending={workspacePending} onCreate={(input) => void createWorkspace(input)} onClose={() => setCreatingWorkspace(false)} />
      )}
      {importOpen && (
        <ImportSessionsModal
          pending={pending}
          onLoad={workspace.listExternalSessions}
          onImport={workspace.importExternalSessions}
          onClose={() => setImportOpen(false)}
        />
      )}

      <div className="toast-stack">
        {toastError && (
          <div className="toast error" role="alert">
            <span>{toastError}</span>
            <button onClick={() => { workspace.setError(null); setWorkspaceError(null); }} aria-label="关闭错误">×</button>
          </div>
        )}
        {!toastError && workspace.notice && <div className="toast" role="status">{workspace.notice}</div>}
      </div>
      <div className="sr-only" aria-live="polite">{activeCount} 个会话节点，{runningCount} 个运行中，{connectionLabels[connection]}</div>
    </div>
  );
}
