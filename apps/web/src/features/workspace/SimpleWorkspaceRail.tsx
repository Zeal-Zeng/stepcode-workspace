import type { WorkspaceSummary } from "../../state/workspace";
import { formatRelative, workspaceStatusLabels } from "../../shared/labels";

interface Props {
  workspaces: WorkspaceSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onCreateWorkspace: () => void;
}

export function SimpleWorkspaceRail({ workspaces, selectedId, onSelect, onCreateWorkspace }: Props) {
  return (
    <aside className="rail" aria-label="Workspace 导航">
      <div className="rail-heading">
        <span className="rail-label">Workspaces</span>
        <button className="icon-btn small" onClick={onCreateWorkspace} title="新建 Workspace" aria-label="新建 Workspace">＋</button>
      </div>
      <nav className="workspace-list">
        {workspaces.map((workspace) => (
          <button
            key={workspace.id}
            className={`workspace-item${workspace.id === selectedId ? " active" : ""}`}
            aria-current={workspace.id === selectedId ? "page" : undefined}
            onClick={() => onSelect(workspace.id)}
            title={workspace.rootPath}
          >
            <span className="workspace-item-top">
              <strong>{workspace.name}</strong>
              <span className={`status-dot ws-${workspace.status}`} aria-label={workspaceStatusLabels[workspace.status]} />
            </span>
            <span className="workspace-path">{workspace.rootPath}</span>
            <span className="workspace-meta">{workspaceStatusLabels[workspace.status]} · {formatRelative(workspace.updatedAt)}</span>
          </button>
        ))}
        {workspaces.length === 0 && (
          <div className="rail-empty">
            <p>还没有 Workspace</p>
            <button className="btn ghost small" onClick={onCreateWorkspace}>创建第一个</button>
          </div>
        )}
      </nav>
      <p className="rail-foot">一个节点 = 一个 Session。子会话自动继承父会话的任务与结果摘要。</p>
    </aside>
  );
}
