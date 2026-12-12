import { describe, expect, it } from "vitest";
import type { ModelInfo } from "@step-workspace/contracts";
import { groupModelsByProvider } from "./models";

const models: ModelInfo[] = [
  { provider: "step", id: "step-5" },
  { provider: "my-openai", id: "gpt-5.1" },
  { provider: "step", id: "step-3.5-flash" },
  { provider: "local-vllm", id: "qwen3-coder-30b" },
];

describe("groupModelsByProvider", () => {
  it("merges non-adjacent entries of one provider and keeps catalog order", () => {
    expect(groupModelsByProvider(models).map(([provider, list]) => [provider, list.map((model) => model.id)]))
      .toEqual([
        ["step", ["step-5", "step-3.5-flash"]],
        ["my-openai", ["gpt-5.1"]],
        ["local-vllm", ["qwen3-coder-30b"]],
      ]);
  });
});
