import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { CanvasMessage, CanvasNode, ModelInfo, ModelRef } from "@step-workspace/contracts";
import { externalProviderLabels, formatTime, harnessLabels, isActive, sessionStatusLabels } from "../../shared/labels";
import { Markdown } from "../../shared/Markdown";
import { groupModelsByProvider } from "../../shared/models";
import { ToolMessage } from "./ToolMessage";

const WIDTH_KEY = "step-workspace.inspector-width";
const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 420;

/** Clamp to [MIN_WIDTH, viewport minus room for the rail and a usable canvas]. */
function applyWidth(width: number): number {
  const clamped = Math.round(Math.max(MIN_WIDTH, Math.min(width, window.innerWidth - 480)));
  document.documentElement.style.setProperty("--inspector-w", `${clamped}px`);
  return clamped;
}

function InspectorResizer() {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_WIDTH);

  useEffect(() => {
    applyWidth(width);
    localStorage.setItem(WIDTH_KEY, String(width));
    const onResize = () => applyWidth(width);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [width]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add("resizing-inspector");
    const onMove = (move: globalThis.PointerEvent) => applyWidth(window.innerWidth - move.clientX);
    const onUp = (up: globalThis.PointerEvent) => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("resizing-inspector");
      setWidth(applyWidth(window.innerWidth - up.clientX));
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 80 : 20;
    if (event.key === "ArrowLeft") setWidth((value) => applyWidth(value + step));
    else if (event.key === "ArrowRight") setWidth((value) => applyWidth(value - step));
    else return;
    event.preventDefault();
  };

  return (
    <div
      className="inspector-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整详情面板宽度"
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      tabIndex={0}
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={onPointerDown}
      onDoubleClick={() => setWidth(applyWidth(DEFAULT_WIDTH))}
      onKeyDown={onKeyDown}
    />
  );
}

type Entry =
  | { kind: "message"; message: CanvasMessage }
  | { kind: "tools"; id: string; messages: CanvasMessage[] };

/** Collapse runs of tool messages into one entry; drop whitespace-only assistant turns. */
function toEntries(messages: CanvasMessage[]): Entry[] {
  const entries: Entry[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      const last = entries.at(-1);
      if (last?.kind === "tools") last.messages.push(message);
      else entries.push({ kind: "tools", id: message.id, messages: [message] });
    } else if (message.content.trim()) {
      entries.push({ kind: "message", message });
    }
  }
  return entries;
}

function toolSummary(messages: CanvasMessage[]): string {
  const counts = new Map<string, number>();
  for (const message of messages) {
    const active = message.toolStatus === "pending" || message.toolStatus === "running";
    if (active || (!message.toolStatus && message.content.endsWith("finished"))) continue;
    const name = message.toolName ?? "tool";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(" · ") || "工具调用";
}

interface Props {
  node: CanvasNode | null;
  nodes: CanvasNode[];
  models: ModelInfo[];
  pending: boolean;
  open: boolean;
  onClose: () => void;
  onChild: (node: CanvasNode) => void;
  onStop: (node: CanvasNode) => void;
  onArchive: (node: CanvasNode, archived: boolean) => void;
  onSelect: (id: string) => void;
  onSend: (node: CanvasNode, message: string) => Promise<boolean>;
  onRename: (node: CanvasNode, title: string) => Promise<boolean>;
  onSetModel: (node: CanvasNode, model: ModelRef) => Promise<boolean>;
  onClearModel: (node: CanvasNode) => Promise<boolean>;
}

export function SessionInspector({ node, nodes, models, pending, open, onClose, onChild, onStop, onArchive, onSelect, onSend, onRename, onSetModel, onClearModel }: Props) {
  const [draft, setDraft] = useState("");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const messageCount = node?.messages.length ?? 0;

  useEffect(() => { setDraft(""); }, [node?.id]);
  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft("");
  }, [node?.id]);

  useEffect(() => {
    if (!editingTitle) return;
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [editingTitle]);

  useEffect(() => {
    const list = scrollRef.current;
    list?.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
  }, [node?.id, messageCount]);

  const className = `inspector${open ? " open" : ""}`;
  if (!node) {
    return (
      <aside className={className} aria-label="会话详情">
        <div className="inspector-empty">
          <div className="empty-illustration small" aria-hidden="true"><span /><span /><span /></div>
          <p>选择画布上的会话节点，查看对话、结果和子会话。</p>
        </div>
      </aside>
    );
  }

  const parent = nodes.find((candidate) => candidate.id === node.parentNodeId) ?? null;
  const children = nodes.filter((candidate) => candidate.parentNodeId === node.id);
  const running = isActive(node.status);
  // The session that hides this one: itself if archived, otherwise the nearest archived ancestor.
  let archivedBy: CanvasNode | null = null;
  for (let cursor: CanvasNode | undefined = node, depth = 0; cursor && depth <= nodes.length; depth += 1) {
    if (cursor.archivedAt) { archivedBy = cursor; break; }
    const parentId: string | null = cursor.parentNodeId;
    cursor = nodes.find((candidate) => candidate.id === parentId);
  }
  const blocked = pending || running || archivedBy !== null;
  const childBlocked = pending || archivedBy !== null;
  const modelValue = node.modelProvider && node.modelId ? `${node.modelProvider}/${node.modelId}` : "";
  const modelIsListed = models.some((model) => model.provider === node.modelProvider && model.id === node.modelId);

  const send = async () => {
    const text = draft.trim();
    if (!text || blocked) return;
    if (await onSend(node, text)) setDraft("");
  };

  const beginTitleEdit = () => {
    setTitleDraft(node.title);
    setEditingTitle(true);
  };

  const saveTitle = async () => {
    const title = titleDraft.trim();
    if (!title) return;
    if (title === node.title) {
      setEditingTitle(false);
      return;
    }
    if (await onRename(node, title)) setEditingTitle(false);
  };

  return (
    <aside className={className} aria-label="会话详情">
      <InspectorResizer />
      <header className="inspector-head">
        <div className="inspector-head-row">
          <span className={`status-pill status-${node.status}`}><span className="status-dot" />{sessionStatusLabels[node.status]}</span>
          <button className="icon-btn small" onClick={onClose} aria-label="关闭详情" title="关闭 (Esc)">✕</button>
        </div>
        <div className="inspector-title-row">
          {editingTitle ? (
            <>
              <input
                ref={titleInputRef}
                className="title-input"
                value={titleDraft}
                maxLength={80}
                disabled={pending}
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void saveTitle();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setEditingTitle(false);
                  }
                }}
                aria-label="会话标题"
              />
              <button className="btn small" onClick={() => void saveTitle()} disabled={pending || !titleDraft.trim()}>保存</button>
              <button className="icon-btn small" onClick={() => setEditingTitle(false)} aria-label="取消修改标题" title="取消">✕</button>
            </>
          ) : (
            <>
              <h2 title={`${node.title}（双击修改）`} onDoubleClick={beginTitleEdit}>{node.title}</h2>
              <button className="icon-btn small title-edit" onClick={beginTitleEdit} aria-label="修改会话标题" title="修改标题（也可双击标题）">✎</button>
            </>
          )}
        </div>
        <p className="inspector-harness">
          执行引擎 <span className={`harness-badge ${node.harness}`}>{harnessLabels[node.harness]}</span>
        </p>
        <p className="inspector-model">
          <label htmlFor="inspector-model">模型</label>
          <select
            id="inspector-model"
            value={modelValue}
            disabled={blocked || models.length === 0 && !modelValue}
            title={running ? "运行中不能切换模型，结束后可切换" : "切换模型，下一轮对话生效"}
            onChange={(event) => {
              const [provider, modelId] = event.target.value.split("/");
              if (provider && modelId) void onSetModel(node, { provider, modelId });
              else void onClearModel(node);
            }}
          >
            <option value="">默认（引擎默认）</option>
            {groupModelsByProvider(models).map(([provider, providerModels]) => (
              <optgroup key={provider} label={provider}>
                {providerModels.map((model) => (
                  <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
                    {model.id}
                  </option>
                ))}
              </optgroup>
            ))}
            {modelValue && !modelIsListed && (
              <option value={modelValue}>{modelValue}（当前）</option>
            )}
          </select>
        </p>
        {node.origin && (
          <p className="inspector-origin">
            导入自 <span className={`import-source ${node.origin.provider}`}>{externalProviderLabels[node.origin.provider]}</span>
            <span title={node.origin.sessionId}> · {node.origin.sessionId.slice(0, 8)}</span>
          </p>
        )}
        {parent && (
          <button className="parent-link" onClick={() => onSelect(parent.id)}>↖ 来自「{parent.title}」</button>
        )}
        <div className="inspector-actions">
          <button className="btn primary small" disabled={childBlocked} title={running ? "运行中也可派生，携带当前进展快照" : "从这里派生子会话"} onClick={() => onChild(node)}>＋ 子会话</button>
          {running && <button className="btn danger small" disabled={pending} onClick={() => onStop(node)}>■ 停止</button>}
          {!archivedBy && (
            <button
              className="btn small"
              disabled={pending || running}
              title={running ? "停止或等待运行结束后可归档" : "从画布隐藏此会话及其子会话，可随时恢复"}
              onClick={() => onArchive(node, true)}
            >归档</button>
          )}
        </div>
      </header>

      {archivedBy && (
        <div className="archived-banner" role="status">
          <span>{archivedBy.id === node.id ? "此会话已归档，不在画布上显示。" : `上级会话「${archivedBy.title}」已归档，此会话随之隐藏。`}</span>
          <button className="btn small" disabled={pending} onClick={() => onArchive(archivedBy, false)}>
            {archivedBy.id === node.id ? "恢复" : "恢复上级"}
          </button>
        </div>
      )}

      <div className="inspector-body" ref={scrollRef}>
        {node.error && <div className="callout error" role="alert"><b>运行失败</b><span>{node.error}</span></div>}

        <section className="conversation" aria-label="对话">
          {toEntries(node.messages).map((entry) => entry.kind === "tools" ? (
            <details key={entry.id} className="tool-group">
              <summary><span className="tool-icon">⚙</span>{toolSummary(entry.messages)}</summary>
              <ul>{entry.messages.map((message) => <ToolMessage key={message.id} message={message} />)}</ul>
            </details>
          ) : (
            <div key={entry.message.id} className={`bubble role-${entry.message.role}`}>
              <div className="bubble-meta">
                <span>{entry.message.role === "user" ? "你" : "Agent"}</span>
                <time>{formatTime(entry.message.timestamp)}</time>
              </div>
              <div className="bubble-content"><Markdown text={entry.message.content} /></div>
            </div>
          ))}
          {running && <div className="thinking"><span /><span /><span />Agent 正在处理</div>}
        </section>

        {node.handoffSummary && (
          <details className="fold">
            <summary>继承的上下文</summary>
            <pre>{node.handoffSummary}</pre>
          </details>
        )}

        {children.length > 0 && (
          <section className="child-list" aria-label="子会话">
            <h3>子会话 · {children.length}</h3>
            {children.map((child) => (
              <button key={child.id} className="child-item" onClick={() => onSelect(child.id)}>
                <span className={`status-dot status-${child.status}`} />
                <span className="child-title">{child.title}</span>
                <span className="child-status">{child.archivedAt ? "已归档" : sessionStatusLabels[child.status]}</span>
              </button>
            ))}
          </section>
        )}
      </div>

      <form className="composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
          rows={2}
          placeholder={archivedBy ? "已归档的会话不能继续对话，恢复后可用" : running ? "会话运行中，结束后可继续对话…" : "继续在这个会话里聊，Enter 发送，Shift+Enter 换行"}
          disabled={blocked}
          aria-label="发送消息"
        />
        <button className="btn primary" type="submit" disabled={blocked || !draft.trim()}>{pending ? "发送中…" : "发送"}</button>
      </form>
    </aside>
  );
}
