import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { workspaceRpcSchema } from "./rpc.ts";

export interface OpencodeConnectionOptions {
  url?: string;
  password?: string;
  username?: string;
}

/** Connect to the local OpenCode service without exposing its password to the browser. */
export async function connectOpencodeWorkspace(options: OpencodeConnectionOptions = {}) {
  const discovered = options.url ? undefined : await Service.discover();
  const url = options.url ?? discovered?.url;
  if (!url) throw new Error("OpenCode service is not running. Start it with `opencode service start`.");
  const auth = options.password
    ? { type: "basic" as const, username: options.username ?? "opencode", password: options.password }
    : discovered?.auth;
  const client = OpenCode.make({
    baseUrl: url,
    ...(auth ? { headers: { authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` } } : {}),
  });
  return client.rpc(workspaceRpcSchema);
}

export type OpencodeWorkspaceRpc = Awaited<ReturnType<typeof connectOpencodeWorkspace>>;
