import { WorkspaceFailure } from "./store.ts";

export interface RpcErrorContext {
  error(type: "not_found" | "invalid_input" | "conflict", message: string, data: { message: string }): unknown;
}

/** Translate storage/runtime failures into the plugin RPC's declared error shape. */
export async function execute<T>(context: RpcErrorContext, action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    if (cause instanceof WorkspaceFailure) {
      throw context.error(cause.type, cause.message, { message: cause.message });
    }
    throw cause;
  }
}
