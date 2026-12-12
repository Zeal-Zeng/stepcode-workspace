import { Schema } from "effect";
import { Ipc } from "@opencode/plugin/gui";

export const WorkspaceEmbed = Ipc.define({
  id: "step-workspace.embed",
  methods: {
    open: {
      input: Schema.Struct({ url: Schema.String }),
      output: Schema.String,
    },
    close: { input: Schema.String },
  },
});
