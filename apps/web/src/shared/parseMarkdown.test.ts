import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "./parseMarkdown";

describe("parseMarkdown", () => {
  it("keeps fenced code verbatim, including markdown-looking lines", () => {
    expect(parseMarkdown("```ts\nconst a = 1;\n# not a heading\n```\nafter")).toEqual([
      { type: "code", lang: "ts", text: "const a = 1;\n# not a heading" },
      { type: "paragraph", children: [{ type: "text", text: "after" }] },
    ]);
  });

  it("treats an unclosed fence as code to the end instead of dropping content", () => {
    expect(parseMarkdown("```\nline")).toEqual([{ type: "code", lang: "", text: "line" }]);
  });

  it("parses ordered lists with start number, continuation lines and nested lists", () => {
    const [list] = parseMarkdown("3. first\n   more\n4. second\n   - inner");
    expect(list).toMatchObject({ type: "list", ordered: true, start: 3 });
    if (list?.type !== "list") throw new Error("expected list");
    expect(list.items[0]).toEqual([{ type: "paragraph", children: [{ type: "text", text: "first\nmore" }] }]);
    expect(list.items[1]?.[1]).toMatchObject({ type: "list", ordered: false });
  });

  it("parses GFM tables with alignment and pads short rows", () => {
    const [table] = parseMarkdown("| a | b |\n|:--|--:|\n| 1 |");
    expect(table).toMatchObject({ type: "table", align: ["left", "right"] });
    if (table?.type !== "table") throw new Error("expected table");
    expect(table.rows).toEqual([[[{ type: "text", text: "1" }], []]]);
  });

  it("does not turn a paragraph containing a pipe into a table", () => {
    expect(parseMarkdown("a | b\nnext")[0]?.type).toBe("paragraph");
  });
});

describe("parseInline", () => {
  it("never produces links for unsafe schemes", () => {
    expect(parseInline("[x](javascript:alert(1))").some((node) => node.type === "link")).toBe(false);
    expect(parseInline("[x](https://a.com)")).toEqual([{ type: "link", href: "https://a.com", children: [{ type: "text", text: "x" }] }]);
  });

  it("autolinks bare URLs without swallowing trailing punctuation", () => {
    expect(parseInline("见 https://a.com/x；以及 https://b.com.")).toEqual([
      { type: "text", text: "见 " },
      { type: "link", href: "https://a.com/x", children: [{ type: "text", text: "https://a.com/x" }] },
      { type: "text", text: "；以及 " },
      { type: "link", href: "https://b.com", children: [{ type: "text", text: "https://b.com" }] },
      { type: "text", text: "." },
    ]);
  });

  it("does not interpret emphasis inside code or intra-word underscores", () => {
    expect(parseInline("`**x**` snake_case_name")).toEqual([
      { type: "code", text: "**x**" },
      { type: "text", text: " snake_case_name" },
    ]);
  });

  it("nests emphasis inside strong", () => {
    expect(parseInline("**a *b***")).toEqual([
      { type: "strong", children: [{ type: "text", text: "a " }, { type: "em", children: [{ type: "text", text: "b" }] }] },
    ]);
  });
});
