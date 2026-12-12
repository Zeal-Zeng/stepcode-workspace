import type { CanvasNode, WorkspaceEvent, WorkspaceView } from "@step-workspace/contracts";
import { sessionStatusLabels } from "../shared/labels";

/** Only the tail is rendered; keep memory bounded on long-lived workspaces. */
const MAX_EVENTS = 200;

export interface EventState {
  events: WorkspaceEvent[];
  lastSequence: number;
}

export const emptyEventState: EventState = { events: [], lastSequence: 0 };

export function mergeEvents(current: EventState, incoming: WorkspaceEvent[], allowBackfill = false): EventState {
  const byId = new Map(current.events.map((event) => [event.id, event]));
  for (const event of incoming) {
    if (!allowBackfill && event.sequence <= current.lastSequence) continue;
    if (byId.has(event.id)) continue;
    byId.set(event.id, event);
  }
  const events = [...byId.values()].sort((a, b) => a.sequence - b.sequence).slice(-MAX_EVENTS);
  return {
    events,
    lastSequence: Math.max(current.lastSequence, events.at(-1)?.sequence ?? 0),
  };
}

/** Canvas events carry the full node snapshot; extract it when present. */
export function nodeFromEvent(event: WorkspaceEvent): CanvasNode | null {
  if (!event.type.startsWith("canvas.node_")) return null;
  const node = event.payload.node;
  return isCanvasNode(node) ? node : null;
}

function isCanvasNode(value: unknown): value is CanvasNode {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string"
    && "workspaceId" in value && typeof value.workspaceId === "string"
    && "status" in value && typeof value.status === "string"
    && "updatedAt" in value && typeof value.updatedAt === "string"
    && "messages" in value && Array.isArray(value.messages);
}

/** Upsert a node snapshot into the view, ignoring snapshots older than what we hold. */
export function applyNode(view: WorkspaceView, node: CanvasNode): WorkspaceView {
  if (node.workspaceId !== view.workspace.id) return view;
  const index = view.canvasNodes.findIndex((candidate) => candidate.id === node.id);
  if (index === -1) return { ...view, canvasNodes: [...view.canvasNodes, node] };
  const existing = view.canvasNodes[index]!;
  if (existing.updatedAt > node.updatedAt) return view;
  const canvasNodes = view.canvasNodes.slice();
  canvasNodes[index] = node;
  return { ...view, canvasNodes };
}

const eventVerbs: Record<string, string> = {
  "canvas.node_created": "已创建",
  "canvas.node_started": "开始运行",
  "canvas.node_progress": "有新进展",
  "canvas.node_renamed": "已修改标题",
  "canvas.node_model_changed": "已切换模型",
  "canvas.node_archived": "已归档",
  "canvas.node_restored": "已恢复",
};

export function describeEvent(event: WorkspaceEvent): string {
  const node = nodeFromEvent(event);
  if (node) {
    const verb = eventVerbs[event.type] ?? sessionStatusLabels[node.status];
    return `「${node.title}」${verb}`;
  }
  for (const key of ["summary", "reason", "outcome"] as const) {
    const text = event.payload[key];
    if (typeof text === "string" && text) return text;
  }
  return event.type;
}
