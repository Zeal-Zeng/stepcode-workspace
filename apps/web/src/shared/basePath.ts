/**
 * The app is served under a sub-path when behind the workspace gateway
 * (e.g. /kapi/workspace.kubebrain.io/<project>/<workspace>/step-workspace/).
 * Every runtime URL must be resolved against this base instead of the origin root.
 */
const rawBase = import.meta.env.BASE_URL || "/";

export const basePath = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;

export function withBase(path: string): string {
  return `${basePath}${path.replace(/^\/+/, "")}`;
}
