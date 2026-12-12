import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ModelCatalog, parseModelList } from "../src/models.ts";

const listing = [
  "provider  model  context  max-out  thinking  images",
  "step  step-3.5-flash  262.1K  64K  no  no",
  "step  step-5  1.0M  128K  yes  yes",
  "openai  gpt-5.1  400K  128K  yes  yes",
  "",
].join("\n");

describe("parseModelList", () => {
  it("parses the CLI table into sized model entries and keeps every provider", () => {
    expect(parseModelList(listing)).toEqual([
      { provider: "step", id: "step-3.5-flash", contextWindow: 268390, maxTokens: 65536, thinking: false, images: false },
      { provider: "step", id: "step-5", contextWindow: 1048576, maxTokens: 131072, thinking: true, images: true },
      { provider: "openai", id: "gpt-5.1", contextWindow: 409600, maxTokens: 131072, thinking: true, images: true },
    ]);
  });

  it("skips malformed lines and tolerates a missing size", () => {
    expect(parseModelList("provider  model\nstep  step-x")).toEqual([
      { provider: "step", id: "step-x" },
    ]);
  });
});

describe("ModelCatalog", () => {
  it("caches a successful listing and refreshes it after the TTL", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "step-models-test-"));
    try {
      const marker = join(fixture, "runs.txt");
      const executable = join(fixture, "step");
      writeFileSync(executable, `#!/bin/sh\necho run >> "${marker}"\ncat "${join(fixture, "listing.txt")}"\n`);
      chmodSync(executable, 0o755);
      writeFileSync(join(fixture, "listing.txt"), listing);

      let now = 0;
      const catalog = new ModelCatalog({ executable, now: () => now, ttlMs: 1000 });
      const first = await catalog.list();
      const second = await catalog.list();
      expect(second).toBe(first);
      expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);

      now = 1000;
      await catalog.list();
      expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("shares one in-flight lookup and allows a retry after a failure", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "step-models-test-"));
    try {
      const marker = join(fixture, "runs.txt");
      const executable = join(fixture, "step");
      writeFileSync(executable, `#!/bin/sh\necho run >> "${marker}"\ncat "${join(fixture, "listing.txt")}"\n`);
      chmodSync(executable, 0o755);
      writeFileSync(join(fixture, "listing.txt"), listing);

      const missing = new ModelCatalog({ executable: join(fixture, "missing") });
      await expect(missing.list()).rejects.toBeTruthy();
      await expect(missing.list()).rejects.toBeTruthy();

      const catalog = new ModelCatalog({ executable });
      const [first, second] = await Promise.all([catalog.list(), catalog.list()]);
      expect(first).toEqual(second);
      expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
