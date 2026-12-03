import { describe, expect, it } from "vitest";
import { decodeJsonl, encodeJsonl, JsonlDecoder, JsonlError } from "./jsonl.ts";

describe("JSONL codec", () => {
  it("round-trips U+2028/U+2029 and escaped newlines as data", () => {
    const value = { type: "message_update", payload: { text: "a\u2028b\u2029c\nd" } };
    const encoded = encodeJsonl(value);
    expect(encoded.endsWith("\n")).toBe(true);
    expect(encoded).not.toContain("\u2028");
    expect(decodeJsonl(encoded)).toEqual([value]);
  });

  it("handles records split across chunks and multibyte UTF-8", () => {
    const bytes = new TextEncoder().encode('{"text":"中文"}\n{"type":"agent_end"}\n');
    const records: unknown[] = [];
    const decoder = new JsonlDecoder((record) => records.push(record));
    for (const byte of bytes) decoder.push(new Uint8Array([byte]));
    decoder.finish();
    expect(records).toEqual([{ text: "中文" }, { type: "agent_end" }]);
  });

  it("accepts CRLF and a final record without LF", () => {
    expect(decodeJsonl('{"id":1}\r\n{"id":2}')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("rejects blank records, malformed JSON, and invalid UTF-8", () => {
    expect(() => decodeJsonl("\n")).toThrow(JsonlError);
    expect(() => decodeJsonl("{bad}\n")).toThrow(JsonlError);
    const decoder = new JsonlDecoder(() => undefined);
    expect(() => decoder.push(new Uint8Array([0xc3]))).not.toThrow();
    expect(() => decoder.finish()).toThrow("Incomplete UTF-8");
  });
});
