import type { CanvasNodeStatus, ExternalSessionProvider, HarnessId, WorkspaceStatus } from "@step-workspace/contracts";
import type { ConnectionState } from "../state/workspace";

export const sessionStatusLabels: Record<CanvasNodeStatus, string> = {
  starting: "启动中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
};

export const workspaceStatusLabels: Record<WorkspaceStatus, string> = {
  draft: "空闲",
  planning: "规划中",
  running: "运行中",
  paused: "已暂停",
  waiting_for_human: "等待输入",
  reviewing: "验收中",
  completed: "已完成",
  failed: "失败",
  canceled: "已取消",
};

export const connectionLabels: Record<ConnectionState, string> = {
  live: "已连接",
  connecting: "连接中",
  reconnecting: "重连中",
  offline: "未连接",
};

export const externalProviderLabels: Record<ExternalSessionProvider, string> = {
  "claude-code": "Claude Code",
  opencode: "OpenCode",
};

export const harnessLabels: Record<HarnessId, string> = {
  stepcode: "StepCode",
  opencode: "OpenCode",
};

export function isActive(status: CanvasNodeStatus): boolean {
  return status === "starting" || status === "running";
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

export function formatRelative(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return new Date(iso).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}
