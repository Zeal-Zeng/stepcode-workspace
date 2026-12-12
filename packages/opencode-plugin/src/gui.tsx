import { createEffect, createMemo, createResource, createSignal, For, onCleanup } from "solid-js";
import { Command, MenuItem, Panel, Plugin, usePlugin, type PanelTab } from "@opencode/plugin/gui";
import { workspaceRpcSchema, type OpencodeCanvasNode } from "./rpc.ts";
import { WorkspaceEmbed } from "./gui/contract.ts";
import { main } from "./gui/main.ts";
import { sessionTreeRows } from "./gui/session-tree.ts";

const statusLabels: Record<string, string> = {
  draft: "草稿",
  planning: "规划中",
  running: "运行中",
  paused: "已暂停",
  waiting_for_human: "等待输入",
  reviewing: "审查中",
  completed: "已完成",
  failed: "失败",
  canceled: "已取消",
};

const nodeStatusLabels: Record<OpencodeCanvasNode["status"], string> = {
  starting: "启动中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
};

interface SessionLike {
  directory: string;
  server: { id: string };
}

function WorkspacePanel(props: { session: () => SessionLike; url: () => string }) {
  const ctx = usePlugin();
  const embed = ctx.main(WorkspaceEmbed);
  const [embedId, setEmbedId] = createSignal<string>();
  const [embedding, setEmbedding] = createSignal(false);
  const [embedError, setEmbedError] = createSignal<string>();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = createSignal<string>();
  const [workspaces, { refetch: refetchWorkspaces }] = createResource(
    () => props.session().directory,
    async (directory) => (await ctx.client.rpc(workspaceRpcSchema).listWorkspaces({ directory })).workspaces,
  );
  const [workspace, { refetch: refetchWorkspace }] = createResource(
    () => selectedWorkspaceId(),
    async (workspaceId) => workspaceId ? ctx.client.rpc(workspaceRpcSchema).getWorkspace({ workspaceId }) : undefined,
  );
  const tree = createMemo(() => sessionTreeRows(workspace()?.canvasNodes ?? []));

  createEffect(() => {
    const current = workspaces();
    if (!current?.length) return;
    if (!current.some((item) => item.id === selectedWorkspaceId())) setSelectedWorkspaceId(current[0]!.id);
  });

  createEffect(() => {
    const directory = props.session().directory;
    const rpc = ctx.client.rpc(workspaceRpcSchema);
    const unsubscribe = rpc.events.on("updated", (event) => {
      if (event.location.directory !== directory) return;
      if (event.data.event.type === "workspace.created") void refetchWorkspaces();
      if (event.data.event.workspaceId === selectedWorkspaceId()) void refetchWorkspace();
    });
    onCleanup(unsubscribe);
  });

  const openExternal = () => void ctx.system.openExternal(props.url());
  const openEmbedded = async () => {
    setEmbedding(true);
    setEmbedError(undefined);
    try {
      setEmbedId(await embed.open({ url: props.url() }, { signal: ctx.signal }));
    } catch (cause) {
      setEmbedError(cause instanceof Error ? cause.message : "无法打开内嵌工作台");
    } finally {
      setEmbedding(false);
    }
  };
  const closeEmbedded = async () => {
    const id = embedId();
    setEmbedId(undefined);
    if (id) await embed.close(id, { signal: ctx.signal }).catch(() => undefined);
  };
  const refresh = async () => {
    await Promise.all([refetchWorkspaces(), refetchWorkspace()]);
  };
  const openSession = (node: OpencodeCanvasNode) => {
    if (!node.harnessSessionId) return;
    ctx.tabs.open({ server: props.session().server.id, id: node.harnessSessionId }, { focus: true });
  };

  return (
    <div class="step-workspace-panel">
      <style>{`
        .step-workspace-panel { display:flex; flex-direction:column; gap:14px; height:100%; padding:18px; box-sizing:border-box; overflow:auto; font:13px/1.5 var(--font-sans, system-ui, sans-serif); color:var(--text-strong, #ddd); }
        .step-workspace-panel * { box-sizing:border-box; }
        .step-workspace-panel h2 { margin:0; font-size:16px; }
        .step-workspace-panel h3 { margin:0; font-size:13px; }
        .step-workspace-panel p { margin:0; color:var(--text-weak, #999); }
        .step-workspace-panel .row { display:flex; gap:8px; flex-wrap:wrap; }
        .step-workspace-panel button { border:1px solid var(--border, #333); background:var(--surface, #222); color:inherit; border-radius:7px; padding:7px 11px; cursor:pointer; font:inherit; text-align:left; }
        .step-workspace-panel button.primary { background:var(--accent, #6d5dfc); border-color:transparent; color:white; }
        .step-workspace-panel button:disabled { opacity:.5; cursor:default; }
        .step-workspace-panel ul { list-style:none; margin:0; padding:0; display:grid; gap:8px; }
        .step-workspace-panel li { border:1px solid var(--border, #333); border-radius:9px; padding:10px 12px; }
        .step-workspace-panel li strong { display:block; }
        .step-workspace-panel li span { color:var(--text-weak, #999); font-size:12px; }
        .step-workspace-panel .workspace-list button { width:100%; }
        .step-workspace-panel .workspace-list button.selected { border-color:var(--accent, #6d5dfc); background:var(--surface-hover, #2a2838); }
        .step-workspace-panel .embed { flex:1; min-height:320px; border:1px solid var(--border, #333); border-radius:10px; overflow:hidden; }
        .step-workspace-panel .error { color:var(--error, #f66); }
        .step-workspace-panel .section-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
        .step-workspace-panel .session-tree { gap:5px; }
        .step-workspace-panel .session-tree li { padding:0; border:0; }
        .step-workspace-panel .session-tree button { width:100%; background:transparent; border-color:transparent; display:grid; gap:3px; }
        .step-workspace-panel .session-tree button:hover { background:var(--surface-hover, #2a2838); }
        .step-workspace-panel .session-tree button.archived { opacity:.55; }
        .step-workspace-panel .session-title { display:flex; align-items:center; gap:7px; min-width:0; }
        .step-workspace-panel .session-title strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .step-workspace-panel .status-dot { width:7px; height:7px; border-radius:50%; background:var(--text-weak, #888); flex:none; }
        .step-workspace-panel .status-dot.running,.step-workspace-panel .status-dot.starting { background:var(--accent, #6d5dfc); }
        .step-workspace-panel .status-dot.completed { background:#4caf7d; }
        .step-workspace-panel .status-dot.failed { background:#ef5b5b; }
        .step-workspace-panel .status-dot.stopped { background:#d59a45; }
        .step-workspace-panel .summary { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      `}</style>
      <header>
        <h2>{ctx.t("title")}</h2>
        <p>{ctx.t("description")}</p>
      </header>
      <div class="row">
        <button class="primary" onClick={() => void openEmbedded()} disabled={embedding() || !!embedId()}>
          {embedding() ? ctx.t("opening") : ctx.t("embed")}
        </button>
        <button onClick={openExternal}>{ctx.t("external")}</button>
        <button onClick={() => void refresh()}>{ctx.t("refresh")}</button>
        {embedId() && <button onClick={() => void closeEmbedded()}>{ctx.t("close")}</button>}
      </div>
      {embedError() && <p class="error">{embedError()}</p>}
      {embedId() && <div class="embed"><ctx.embeds.View id={embedId()} visible={true} page={props.url()} radius={8} /></div>}
      <section>
        <div class="section-head"><h3>{ctx.t("workspaces")}</h3><span>{workspaces()?.length ?? 0}</span></div>
        {workspaces.loading && <p>{ctx.t("loading")}</p>}
        {workspaces.error && <p class="error">{workspaces.error.message}</p>}
        <ul class="workspace-list">
          <For each={workspaces()}>
            {(item) => (
              <li>
                <button class={selectedWorkspaceId() === item.id ? "selected" : ""} onClick={() => setSelectedWorkspaceId(item.id)}>
                  <strong>{item.name}</strong>
                  <span>{statusLabels[item.status] ?? item.status} · {item.rootPath}</span>
                </button>
              </li>
            )}
          </For>
        </ul>
        {workspaces()?.length === 0 && <p>{ctx.t("empty")}</p>}
      </section>
      {selectedWorkspaceId() && (
        <section>
          <div class="section-head">
            <h3>{ctx.t("sessions")}</h3>
            <span>{tree().length}</span>
          </div>
          {workspace.loading && <p>{ctx.t("loading")}</p>}
          {workspace.error && <p class="error">{workspace.error.message}</p>}
          <ul class="session-tree">
            <For each={tree()}>
              {({ node, depth }) => (
                <li>
                  <button
                    class={node.archivedAt ? "archived" : ""}
                    style={{ "padding-left": `${8 + depth * 15}px` }}
                    onClick={() => openSession(node)}
                    disabled={!node.harnessSessionId}
                    title={node.harnessSessionId ? ctx.t("openNative") : node.title}
                  >
                    <span class="session-title">
                      <span class={`status-dot ${node.status}`} />
                      <strong>{node.title}</strong>
                    </span>
                    <span>
                      {nodeStatusLabels[node.status]}{node.archivedAt ? ` · ${ctx.t("archived")}` : ""} · {node.messages.length} {ctx.t("messages")}
                    </span>
                    {node.summary && <span class="summary">{node.summary}</span>}
                  </button>
                </li>
              )}
            </For>
          </ul>
          {workspace() && tree().length === 0 && <p>{ctx.t("noSessions")}</p>}
        </section>
      )}
    </div>
  );
}

export default Plugin.define({
  i18n: {
    en: {
      title: "Step Workspace",
      description: "Session tree and live status for the current project",
      embed: "Embed full workspace",
      external: "Open in browser",
      opening: "Opening…",
      close: "Close embedded view",
      refresh: "Refresh",
      workspaces: "Project workspaces",
      sessions: "Sessions",
      loading: "Loading…",
      empty: "No workspaces yet. Create one in the full workspace.",
      noSessions: "No sessions yet. Create one in the full workspace.",
      openNative: "Open native OpenCode session",
      archived: "Archived",
      messages: "messages",
      "command.open": "Open Step Workspace",
      "panel.open": "Open session workspace",
    },
    zh: {
      title: "Step Workspace",
      description: "当前项目的会话树与实时运行状态",
      embed: "内嵌完整工作台",
      external: "在浏览器打开",
      opening: "正在打开…",
      close: "关闭内嵌视图",
      refresh: "刷新",
      workspaces: "项目工作区",
      sessions: "会话树",
      loading: "正在加载…",
      empty: "尚无工作区，请在完整工作台中创建。",
      noSessions: "尚无会话，请在完整工作台中创建。",
      openNative: "打开原生 OpenCode 会话",
      archived: "已归档",
      messages: "条消息",
      "command.open": "打开 Step Workspace",
      "panel.open": "打开会话工作台",
    },
  },
  setup(ctx) {
    const url = () => String(ctx.options.workspaceUrl ?? "http://127.0.0.1:8787").replace(/\/$/, "");
    const tab: PanelTab = {
      id: "main",
      get title() { return ctx.t("title"); },
      closable: "compact",
      fallback: true,
    };
    const open = () => {
      const session = ctx.sessions.current();
      if (session) ctx.layout.open(`${ctx.id}:main`, session);
      else void ctx.system.openExternal(url());
    };

    ctx.add(Command, (): Command => ({
      id: "open",
      title: ctx.t("command.open"),
      description: ctx.t("description"),
      keywords: "workspace sessions canvas 会话 画布",
      featured: true,
      run: open,
    }));
    ctx.add(MenuItem, (): MenuItem => ({
      menu: "session.panel",
      id: "workspace",
      title: ctx.t("panel.open"),
      description: ctx.t("description"),
      icon: "file-tree",
      keybind: `${ctx.id}.open`,
      run: open,
    }));
    ctx.add(Panel, {
      id: "main",
      region: "side",
      width: 560,
      mobile: { get title() { return ctx.t("title"); }, order: 45, kind: "menu", icon: "file-tree" },
      list: (input) => input.open.includes("main") ? [tab] : [],
      render: (props) => <WorkspacePanel session={() => props.session} url={url} />,
    });
  },
  main,
});
