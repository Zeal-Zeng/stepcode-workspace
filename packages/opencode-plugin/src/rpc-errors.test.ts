import { describe, expect, it, vi } from "vitest";
import { execute, type RpcErrorContext } from "./rpc-errors.ts";
import { WorkspaceFailure } from "./store.ts";

describe("execute", () => {
  it("passes the declared error data required by OpenCode RPC", async () => {
    const error = vi.fn((type: string, message: string, data: { message: string }) => ({ type, message, data }));
    const context: RpcErrorContext = { error };

    await expect(execute(context, async () => {
      throw new WorkspaceFailure("not_found", "Unknown workspace ws_missing");
    })).rejects.toEqual({
      type: "not_found",
      message: "Unknown workspace ws_missing",
      data: { message: "Unknown workspace ws_missing" },
    });
    expect(error).toHaveBeenCalledWith(
      "not_found",
      "Unknown workspace ws_missing",
      { message: "Unknown workspace ws_missing" },
    );
  });

  it("preserves unexpected failures", async () => {
    const failure = new Error("unexpected");
    const context: RpcErrorContext = { error: vi.fn() };
    await expect(execute(context, () => { throw failure; })).rejects.toBe(failure);
    expect(context.error).not.toHaveBeenCalled();
  });
});
