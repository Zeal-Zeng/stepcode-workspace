export class JsonlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonlError";
  }
}

/** Strict JSONL: LF is the only delimiter; U+2028/U+2029 are string data. */
export class JsonlDecoder {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = "";

  constructor(private readonly onRecord: (value: unknown) => void) {}

  push(chunk: string | Uint8Array): void {
    let text: string;
    try {
      text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    } catch {
      throw new JsonlError("Invalid UTF-8 in JSONL stream");
    }
    this.buffer += text;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  /** Finish at EOF. A final record does not need a trailing LF. */
  finish(): void {
    try {
      this.buffer += this.decoder.decode();
    } catch {
      throw new JsonlError("Incomplete UTF-8 sequence in JSONL stream");
    }
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      this.consumeLine(line);
    }
  }

  private consumeLine(line: string): void {
    // Accept CRLF input, but never split on Unicode line separators.
    const record = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (record.trim().length === 0) {
      throw new JsonlError("Empty JSONL record");
    }
    let value: unknown;
    try {
      value = JSON.parse(record) as unknown;
    } catch (error) {
      throw new JsonlError(`Invalid JSON record: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.onRecord(value);
  }
}

export function encodeJsonl(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new JsonlError("Value is not JSON serializable");
  }
  return `${json.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")}\n`;
}

export function decodeJsonl(input: string): unknown[] {
  const records: unknown[] = [];
  const decoder = new JsonlDecoder((record) => records.push(record));
  decoder.push(input);
  decoder.finish();
  return records;
}
