import type { ModelInfo } from "@step-workspace/contracts";

/** Group a model catalog by provider, preserving catalog order. */
export function groupModelsByProvider(models: ModelInfo[]): [provider: string, models: ModelInfo[]][] {
  const groups = new Map<string, ModelInfo[]>();
  for (const model of models) {
    const list = groups.get(model.provider);
    if (list) list.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups];
}
