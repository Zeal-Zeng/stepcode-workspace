import { createApp } from "./app.ts";
import { connectOpencodeWorkspace } from "@step-workspace/opencode-plugin/client";

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const opencodeWorkspace = process.env.WORKSPACE_BACKEND === "opencode"
  ? await connectOpencodeWorkspace({
      ...(process.env.OPENCODE_SERVER_URL ? { url: process.env.OPENCODE_SERVER_URL } : {}),
      ...(process.env.OPENCODE_SERVER_PASSWORD ? { password: process.env.OPENCODE_SERVER_PASSWORD } : {}),
      ...(process.env.OPENCODE_SERVER_USERNAME ? { username: process.env.OPENCODE_SERVER_USERNAME } : {}),
    })
  : undefined;
const app = await createApp({ logger: true, ...(opencodeWorkspace ? { opencodeWorkspace } : {}) });

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
