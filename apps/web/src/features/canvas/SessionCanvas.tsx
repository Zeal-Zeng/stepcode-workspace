import {
  Background, BackgroundVariant, Controls, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider,
  useNodesInitialized, useReactFlow, type NodeProps,
} from "@xyflow/react";
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasNode } from "@step-workspace/contracts";
import { externalProviderLabels, formatRelative, isActive, sessionStatusLabels } from "../../shared/labels";
import { buildSessionGraph, type SessionFlowNode } from "./sessionCanvasModel";

interface CanvasActions {
  onChild: (node: CanvasNode) => void;
}

const CanvasActionsContext = createContext<CanvasActions>({ onChild: () => undefined });

const SessionNode = memo(function SessionNode({ data, selected }: NodeProps<SessionFlowNode>) {
  const { node, childCount, archived } = data;
  const { onChild } = useContext(CanvasActionsContext);
  const preview = node.error ?? (node.summary || node.prompt);
  const turns = node.messages.filter((message) => message.role === "user").length;
  return (
    <div className={`session-node status-${node.status}${selected ? " selected" : ""}${archived ? " archived" : ""}`}>
      <Handle id="in" type="target" position={Position.Left} isConnectable={false} />
      <div className="session-node-head">
        <span className={`status-pill status-${node.status}`}><span className="status-dot" />{sessionStatusLabels[node.status]}</span>
        {node.origin && (
          <span className={`origin-tag ${node.origin.provider}`} title={`导入自 ${externalProviderLabels[node.origin.provider]}`}>
            {externalProviderLabels[node.origin.provider]}
          </span>
        )}
        {archived ? <span className="archived-tag">已归档</span> : <time dateTime={node.updatedAt}>{formatRelative(node.updatedAt)}</time>}
      </div>
      <strong className="session-node-title">{node.title}</strong>
      <p className={node.error ? "session-node-preview is-error" : "session-node-preview"}>{preview}</p>
      <div className="session-node-foot">
        <span>{turns} 轮对话{childCount ? ` · ${childCount} 个子会话` : ""}</span>
        <button
          type="button"
          className="node-child-btn nodrag"
          disabled={archived || isActive(node.status)}
          title={archived ? "恢复后可派生子会话" : isActive(node.status) ? "运行结束后可派生子会话" : "从这里派生子会话"}
          onClick={(event) => { event.stopPropagation(); onChild(node); }}
        >＋ 子会话</button>
      </div>
      <Handle id="out" type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
});

const nodeTypes = { session: SessionNode };

interface Props extends CanvasActions {
  nodes: CanvasNode[];
  /** Ids rendered as archived (dimmed); only present in `nodes` when archived sessions are shown. */
  archived: ReadonlySet<string>;
  /** Archived sessions currently hidden from `nodes`. */
  hiddenCount: number;
  onShowArchived: () => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onClearSelection: () => void;
  onCreateRoot: () => void;
  onImport: () => void;
}

function SessionCanvasContent({ nodes, archived, hiddenCount, onShowArchived, selectedId, onSelect, onClearSelection, onChild, onCreateRoot, onImport }: Props) {
  const flow = useReactFlow();
  const nodesInitialized = useNodesInitialized({ includeHiddenNodes: true });
  const [edgesReady, setEdgesReady] = useState(false);
  const graph = useMemo(() => buildSessionGraph(nodes, selectedId, archived), [nodes, selectedId, archived]);
  const actions = useMemo(() => ({ onChild }), [onChild]);

  // Edges render only after handles are measured, otherwise React Flow draws them at the origin.
  useEffect(() => {
    if (!nodesInitialized) {
      setEdgesReady(false);
      return;
    }
    const frame = requestAnimationFrame(() => setEdgesReady(true));
    return () => cancelAnimationFrame(frame);
  }, [nodesInitialized, nodes.length]);

  // Keep new nodes in view as the tree grows.
  const previousCount = useRef(nodes.length);
  useEffect(() => {
    if (nodes.length > previousCount.current && nodesInitialized) {
      void flow.fitView({ padding: 0.2, maxZoom: 1, duration: 300 });
    }
    if (nodesInitialized) previousCount.current = nodes.length;
  }, [nodes.length, nodesInitialized, flow]);

  return (
    <CanvasActionsContext.Provider value={actions}>
    <div className="canvas-viewport" role="region" aria-label="会话画布">
      <ReactFlow
        nodes={graph.flowNodes}
        edges={edgesReady ? graph.edges : []}
        nodeTypes={nodeTypes}
        onNodeClick={(_, node) => onSelect(node.id)}
        onPaneClick={onClearSelection}
        nodesConnectable={false}
        nodesDraggable={false}
        elementsSelectable
        deleteKeyCode={null}
        minZoom={0.25}
        maxZoom={1.5}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--canvas-dot)" />
        <MiniMap<SessionFlowNode>
          pannable
          zoomable
          nodeBorderRadius={6}
          nodeColor={(item) => `var(--status-${item.data.node.status})`}
          maskColor="var(--minimap-mask)"
        />
        <Controls showInteractive={false} />
      </ReactFlow>
      {nodes.length === 0 && (
        <div className="canvas-empty">
          <div className="empty-illustration" aria-hidden="true"><span /><span /><span /></div>
          <h2>{hiddenCount > 0 ? "会话都已归档" : "画布还是空的"}</h2>
          <p>
            {hiddenCount > 0
              ? `${hiddenCount} 个会话已归档，不在画布上显示。可以查看并恢复，或新建一个会话。`
              : "新建一个会话，输入任务后立即执行。之后可以从任意节点派生子会话，上下文会自动带过去。"}
          </p>
          <div className="canvas-empty-actions">
            {hiddenCount > 0 && <button className="btn" onClick={onShowArchived}>显示已归档</button>}
            <button className="btn" onClick={onImport}>导入外部会话</button>
            <button className="btn primary" onClick={onCreateRoot}>＋ 新建会话</button>
          </div>
        </div>
      )}
    </div>
    </CanvasActionsContext.Provider>
  );
}

export function SessionCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <SessionCanvasContent {...props} />
    </ReactFlowProvider>
  );
}
