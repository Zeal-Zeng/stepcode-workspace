import type { Edge, Node } from "@xyflow/react";
import type { CanvasNode } from "@step-workspace/contracts";
import { isActive, sessionStatusLabels } from "../../shared/labels";

export const NODE_WIDTH = 280;
export const NODE_HEIGHT = 136;
const COLUMN_GAP = 96;
const ROW_GAP = 28;

export type SessionNodeData = { node: CanvasNode; childCount: number; archived: boolean };
export type SessionFlowNode = Node<SessionNodeData, "session">;
export type SessionFlowEdge = Edge;

const byCreated = (a: CanvasNode, b: CanvasNode) => a.createdAt.localeCompare(b.createdAt);

/** Ids of sessions hidden by archiving: the archived node itself plus every descendant. */
export function archivedIds(nodes: CanvasNode[]): Set<string> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const memo = new Map<string, boolean>();
  const isArchived = (node: CanvasNode, seen: Set<string>): boolean => {
    const known = memo.get(node.id);
    if (known !== undefined) return known;
    seen.add(node.id);
    const parent = node.parentNodeId ? byId.get(node.parentNodeId) : undefined;
    const result = Boolean(node.archivedAt) || (parent !== undefined && !seen.has(parent.id) && isArchived(parent, seen));
    memo.set(node.id, result);
    return result;
  };
  return new Set(nodes.filter((node) => isArchived(node, new Set())).map((node) => node.id));
}

/**
 * Horizontal tidy tree: depth → column, leaves stack top-to-bottom in creation order,
 * each parent is vertically centered on its children. Nodes with a missing parent become roots.
 */
export function buildSessionGraph(
  nodes: CanvasNode[],
  selectedId: string | null,
  archived: ReadonlySet<string>,
): { flowNodes: SessionFlowNode[]; edges: SessionFlowEdge[] } {
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map<string, CanvasNode[]>();
  const roots: CanvasNode[] = [];
  for (const node of nodes) {
    if (node.parentNodeId && ids.has(node.parentNodeId) && node.parentNodeId !== node.id) {
      const siblings = children.get(node.parentNodeId) ?? [];
      siblings.push(node);
      children.set(node.parentNodeId, siblings);
    } else {
      roots.push(node);
    }
  }

  const positions = new Map<string, { x: number; y: number }>();
  const visited = new Set<string>();
  let nextLeafY = 0;
  const place = (node: CanvasNode, depth: number): number => {
    visited.add(node.id);
    const kids = (children.get(node.id) ?? []).filter((kid) => !visited.has(kid.id)).sort(byCreated);
    let y: number;
    if (kids.length === 0) {
      y = nextLeafY;
      nextLeafY += NODE_HEIGHT + ROW_GAP;
    } else {
      const childYs = kids.map((kid) => place(kid, depth + 1));
      y = (childYs[0]! + childYs.at(-1)!) / 2;
    }
    positions.set(node.id, { x: depth * (NODE_WIDTH + COLUMN_GAP), y });
    return y;
  };
  for (const root of roots.sort(byCreated)) {
    place(root, 0);
    nextLeafY += ROW_GAP;
  }

  const flowNodes: SessionFlowNode[] = nodes.flatMap((node) => {
    const position = positions.get(node.id);
    if (!position) return [];
    return [{
      id: node.id,
      type: "session",
      position,
      data: { node, childCount: children.get(node.id)?.length ?? 0, archived: archived.has(node.id) },
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      selected: node.id === selectedId,
      ariaLabel: `${node.title}，${sessionStatusLabels[node.status]}`,
    }];
  });

  const edges: SessionFlowEdge[] = nodes.flatMap((node) => {
    if (!node.parentNodeId || !positions.has(node.parentNodeId) || node.parentNodeId === node.id) return [];
    return [{
      id: `${node.parentNodeId}-${node.id}`,
      source: node.parentNodeId,
      target: node.id,
      sourceHandle: "out",
      targetHandle: "in",
      type: "smoothstep",
      animated: isActive(node.status),
      className: `session-edge status-${node.status}`,
    }];
  });

  return { flowNodes, edges };
}
