import type { OpencodeCanvasNode } from "../rpc.ts";

export interface SessionTreeRow {
  readonly node: OpencodeCanvasNode;
  readonly depth: number;
}

/** Flatten the workspace session tree while tolerating incomplete or cyclic imported data. */
export function sessionTreeRows(nodes: readonly OpencodeCanvasNode[]): SessionTreeRow[] {
  const byParent = new Map<string | null, OpencodeCanvasNode[]>();
  const ids = new Set(nodes.map((node) => node.id));
  for (const node of nodes) {
    const parent = node.parentNodeId && ids.has(node.parentNodeId) ? node.parentNodeId : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(node);
    byParent.set(parent, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  const rows: SessionTreeRow[] = [];
  const visited = new Set<string>();
  const visit = (node: OpencodeCanvasNode, depth: number) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    rows.push({ node, depth });
    for (const child of byParent.get(node.id) ?? []) visit(child, depth + 1);
  };
  for (const root of byParent.get(null) ?? []) visit(root, 0);
  for (const node of nodes) visit(node, 0);
  return rows;
}
