import { useEffect, useMemo, useState } from "react";
import type {
  ExternalSessionProvider,
  ExternalSessionSummary,
  ImportExternalSessionsInput,
  ImportExternalSessionsResponse,
} from "@step-workspace/contracts";
import { Modal } from "../../shared/Modal";
import { externalProviderLabels } from "../../shared/labels";

interface Props {
  pending: boolean;
  onLoad: () => Promise<ExternalSessionSummary[]>;
  onImport: (input: ImportExternalSessionsInput) => Promise<ImportExternalSessionsResponse | null>;
  onClose: () => void;
}

type ProviderFilter = "all" | ExternalSessionProvider;

function selectionKey(session: ExternalSessionSummary): string {
  return `${session.provider}:${session.id}`;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function ImportSessionsModal({ pending, onLoad, onImport, onClose }: Props) {
  const [sessions, setSessions] = useState<ExternalSessionSummary[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ProviderFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const load = () => {
    setLoading(true);
    setLoadError(null);
    onLoad().then((result) => {
      setSessions(result);
      setLoading(false);
    }).catch((cause: unknown) => {
      setLoadError(cause instanceof Error ? cause.message : "读取外部会话失败");
      setLoading(false);
    });
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    onLoad().then((result) => {
      if (!active) return;
      setSessions(result);
      setLoading(false);
    }).catch((cause: unknown) => {
      if (!active) return;
      setLoadError(cause instanceof Error ? cause.message : "读取外部会话失败");
      setLoading(false);
    });
    return () => { active = false; };
  }, [onLoad]);

  const visible = useMemo(
    () => (sessions ?? []).filter((session) => filter === "all" || session.provider === filter),
    [sessions, filter],
  );
  const allVisibleSelected = visible.length > 0 && visible.every((session) => selected.has(selectionKey(session)));

  const toggle = (session: ExternalSessionSummary) => {
    const key = selectionKey(session);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((current) => {
      const next = new Set(current);
      for (const session of visible) {
        const key = selectionKey(session);
        if (allVisibleSelected) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  };

  const submit = async () => {
    if (selected.size === 0 || pending) return;
    const chosen = (sessions ?? []).filter((session) => selected.has(selectionKey(session)));
    const result = await onImport({
      sessions: chosen.map((session) => ({ provider: session.provider, id: session.id })),
    });
    if (result) onClose();
  };

  const countFor = (value: ProviderFilter) =>
    value === "all" ? sessions?.length ?? 0 : sessions?.filter((session) => session.provider === value).length ?? 0;

  return (
    <Modal
      kicker="IMPORT SESSIONS"
      title="导入外部会话"
      description="从 Claude Code 或 OpenCode 读取当前 Workspace 目录下的历史会话，导入后作为已完成节点继续对话。"
      pending={pending}
      onSubmit={() => { void submit(); }}
      onClose={onClose}
      actions={<>
        <span className="import-selection">{selected.size > 0 ? `已选 ${selected.size} 个` : "选择要导入的会话"}</span>
        <button className="btn ghost" type="button" onClick={onClose} disabled={pending}>取消</button>
        <button className="btn primary" type="submit" disabled={pending || selected.size === 0}>
          {pending ? "正在导入…" : `导入${selected.size > 0 ? ` ${selected.size} 个` : ""}`}
        </button>
      </>}
    >
      <div className="import-tabs" role="tablist" aria-label="会话来源">
        {(["all", "claude-code", "opencode"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            className={`import-tab${filter === value ? " active" : ""}`}
            onClick={() => setFilter(value)}
          >
            {value === "all" ? "全部" : externalProviderLabels[value]}
            <span>{countFor(value)}</span>
          </button>
        ))}
      </div>

      {loading && <p className="import-state">正在读取本地会话…</p>}
      {!loading && loadError && (
        <div className="import-state error">
          <p>{loadError}</p>
          <button className="btn ghost" type="button" onClick={load}>重试</button>
        </div>
      )}
      {!loading && !loadError && sessions && sessions.length === 0 && (
        <p className="import-state">当前目录下没有可导入的会话。Claude Code 或 OpenCode 在该目录产生过会话后会显示在这里。</p>
      )}
      {!loading && !loadError && sessions && sessions.length > 0 && (
        <>
          <div className="import-list-head">
            <span>{visible.length} 个会话</span>
            {visible.length > 0 && (
              <button className="btn ghost tiny" type="button" onClick={toggleAll}>
                {allVisibleSelected ? "取消全选" : "全选"}
              </button>
            )}
          </div>
          <div className="import-list">
            {visible.map((session) => {
              const key = selectionKey(session);
              return (
                <label className={`import-row${selected.has(key) ? " selected" : ""}`} key={key}>
                  <input type="checkbox" checked={selected.has(key)} onChange={() => toggle(session)} />
                  <span className="import-main">
                    <span className="import-title">{session.title}</span>
                    <span className="import-meta">
                      <span className={`import-source ${session.provider}`}>{externalProviderLabels[session.provider]}</span>
                      {formatTime(session.updatedAt)} · {session.messageCount} 条消息
                    </span>
                    <span className="import-preview">{session.preview}</span>
                  </span>
                </label>
              );
            })}
            {visible.length === 0 && <p className="import-state">该来源没有会话。</p>}
          </div>
        </>
      )}
    </Modal>
  );
}
