import type { HarnessId } from "@step-workspace/contracts";
import type { HarnessAdapter } from "./types.ts";

export interface HarnessHealthReport {
  id: HarnessId;
  name: string;
  ok: boolean;
  version?: string;
  message?: string;
}

/**
 * The adapters a deployment can run, with one engine selected as the default
 * for new sessions. Sessions keep the engine they were created with.
 */
export class HarnessRegistry {
  readonly default: HarnessAdapter;
  private readonly adapters = new Map<HarnessId, HarnessAdapter>();

  constructor(adapters: HarnessAdapter[]) {
    const [first] = adapters;
    if (!first) throw new Error("At least one harness adapter is required");
    this.default = first;
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.id)) throw new Error(`Duplicate harness adapter: ${adapter.id}`);
      this.adapters.set(adapter.id, adapter);
    }
  }

  get(id?: HarnessId | null): HarnessAdapter {
    if (!id) return this.default;
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Harness "${id}" is not configured on this host`);
    return adapter;
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  async healthCheck(): Promise<HarnessHealthReport[]> {
    return Promise.all(this.list().map(async (adapter) => {
      const health = await adapter.healthCheck().catch((error: unknown) => ({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }));
      return { id: adapter.id, name: adapter.name, ...health };
    }));
  }
}
