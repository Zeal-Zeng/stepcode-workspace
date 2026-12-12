import { WebContentsView, type BrowserWindow } from "electron";
import type { Plugin } from "@opencode/plugin/gui";
import { WorkspaceEmbed } from "./contract.ts";

interface OpenEmbed {
  id: string;
  view: WebContentsView;
  dispose: () => void;
}

export const main: Plugin.MainSetup = (ctx) => {
  const embeds = new Map<number, OpenEmbed>();

  const close = (windowID: number) => {
    const current = embeds.get(windowID);
    if (!current) return;
    embeds.delete(windowID);
    current.dispose();
    current.view.webContents.close();
  };

  ctx.provide(WorkspaceEmbed, {
    open: async (input, caller) => {
      const window = ctx.windows.get(caller.window);
      if (!window) throw new Error("The OpenCode window is no longer available");
      close(caller.window);
      const view = new WebContentsView({
        webPreferences: {
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
        },
      });
      const embed = ctx.embeds.create(view, window);
      embeds.set(caller.window, { id: embed.id, view, dispose: embed.dispose });
      await view.webContents.loadURL(input.url);
      embed.show(true);
      return embed.id;
    },
    close: (id, caller) => {
      if (embeds.get(caller.window)?.id !== id) return;
      close(caller.window);
    },
  });

  const onClose = (window: BrowserWindow) => close(window.id);
  ctx.windows.on("close", onClose);
  ctx.onCleanup(() => {
    for (const windowID of [...embeds.keys()]) close(windowID);
  });
};
