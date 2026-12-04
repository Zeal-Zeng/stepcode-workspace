import { describe, expect, it } from "vitest";
import type { HarnessAdapter, HarnessHealth } from "./types.ts";
import { HarnessRegistry } from "./registry.ts";

function adapter(id: HarnessAdapter["id"], health: HarnessHealth = { ok: true }): HarnessAdapter {
  return {
    id,
    name: `${id}-adapter`,
    async startSession() {
      throw new Error("not used");
    },
    async healthCheck() {
      return health;
    },
  };
}

describe("HarnessRegistry", () => {
  it("treats the first adapter as the default", () => {
    const stepcode = adapter("stepcode");
    const registry = new HarnessRegistry([stepcode, adapter("opencode")]);
    expect(registry.default).toBe(stepcode);
    expect(registry.get()).toBe(stepcode);
    expect(registry.get(null)).toBe(stepcode);
    expect(registry.get("opencode").id).toBe("opencode");
    expect(registry.list().map((item) => item.id)).toEqual(["stepcode", "opencode"]);
  });

  it("selects the configured engine when it is registered first", () => {
    const opencode = adapter("opencode");
    const registry = new HarnessRegistry([opencode, adapter("stepcode")]);
    expect(registry.default.id).toBe("opencode");
    expect(registry.get().id).toBe("opencode");
  });

  it("rejects an empty adapter list and duplicate ids", () => {
    expect(() => new HarnessRegistry([])).toThrow(/At least one harness adapter/);
    expect(() => new HarnessRegistry([adapter("stepcode"), adapter("stepcode")]))
      .toThrow(/Duplicate harness adapter: stepcode/);
  });

  it("reports a missing engine instead of falling back to the default", () => {
    const registry = new HarnessRegistry([adapter("stepcode")]);
    expect(() => registry.get("opencode")).toThrow(/Harness "opencode" is not configured/);
  });

  it("folds health checks into one report per adapter, keeping failures", async () => {
    const registry = new HarnessRegistry([
      adapter("stepcode", { ok: true, version: "1.2.3" }),
      adapter("opencode", { ok: false, message: "HTTP 503" }),
    ]);
    await expect(registry.healthCheck()).resolves.toEqual([
      { id: "stepcode", name: "stepcode-adapter", ok: true, version: "1.2.3" },
      { id: "opencode", name: "opencode-adapter", ok: false, message: "HTTP 503" },
    ]);
  });
});
