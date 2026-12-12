import { execFile } from "node:child_process";
import type { ModelInfo } from "@step-workspace/contracts";

export interface ModelCatalogOptions {
  /** StepCode binary that answers `--list-models`. */
  executable: string;
  timeoutMs?: number;
  /** How long a successful listing is reused; 0 disables caching. */
  ttlMs?: number;
  now?: () => number;
}

/**
 * Model choices come from the engine CLI, not the RPC protocol: the StepCode
 * RPC surface has no `list_models` command, but `step --list-models` prints the
 * provider catalog as fixed-width columns.
 */
export class ModelCatalog {
  private cached: { at: number; models: ModelInfo[] } | undefined;
  private inFlight: Promise<ModelInfo[]> | undefined;

  constructor(private readonly options: ModelCatalogOptions) {}

  list(): Promise<ModelInfo[]> {
    const now = this.options.now?.() ?? Date.now();
    const ttl = this.options.ttlMs ?? 60_000;
    if (this.cached && now - this.cached.at < ttl) return Promise.resolve(this.cached.models);
    if (this.inFlight) return this.inFlight;
    const { promise, resolve, reject } = Promise.withResolvers<ModelInfo[]>();
    execFile(
      this.options.executable,
      ["--list-models"],
      { timeout: this.options.timeoutMs ?? 10_000 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(parseModelList(stdout));
      },
    );
    this.inFlight = promise
      .then((models) => {
        this.cached = { at: now, models };
        return models;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }
}

/** Parse `step --list-models` output: `provider  model  context  max-out  thinking  images`. */
export function parseModelList(output: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^provider\s+model\b/i.test(trimmed)) continue;
    const [provider, id, context, maxOut, thinking, images] = trimmed.split(/\s{2,}/);
    if (!provider || !id) continue;
    const contextWindow = parseModelSize(context);
    const maxTokens = parseModelSize(maxOut);
    models.push({
      provider,
      id,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(thinking === "yes" || thinking === "no" ? { thinking: thinking === "yes" } : {}),
      ...(images === "yes" || images === "no" ? { images: images === "yes" } : {}),
    });
  }
  return models;
}

function parseModelSize(cell: string | undefined): number | undefined {
  const match = cell ? /^([\d.]+)\s*([KMB])?$/i.exec(cell.trim()) : null;
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = match[2]?.toUpperCase();
  const factor = unit === "K" ? 1024 : unit === "M" ? 1024 ** 2 : unit === "B" ? 1024 ** 3 : 1;
  return Math.round(value * factor);
}
