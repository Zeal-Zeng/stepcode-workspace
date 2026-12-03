/**
 * Minimal, dependency-free Markdown parser for chat content.
 * Produces a plain AST rendered by `Markdown.tsx`; no HTML passthrough, so output is XSS-safe by construction.
 */

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "br" };

export type Block =
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; children: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: Block[][] }
  | { type: "table"; align: Array<"left" | "center" | "right" | null>; head: Inline[][]; rows: Inline[][][] }
  | { type: "hr" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Only these schemes become clickable; anything else (javascript:, data:, …) stays plain text. */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  return /^(https?:|mailto:)/i.test(href) ? href : null;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || LIST_ITEM.test(line);
}

export function parseMarkdown(source: string): Block[] {
  return parseBlocks(source.replace(/\r\n?/g, "\n").split("\n"));
}

function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  const at = (index: number) => lines[index] ?? "";
  let i = 0;
  while (i < lines.length) {
    const line = at(i);
    if (!line.trim()) { i += 1; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !at(i).trimStart().startsWith(marker)) body.push(at(i++));
      i += 1; // closing fence (or EOF)
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: (heading[1] ?? "#").length, children: parseInline(heading[2] ?? "") });
      i += 1;
      continue;
    }

    if (HR.test(line)) { blocks.push({ type: "hr" }); i += 1; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && at(i).trim() && (QUOTE.test(at(i)) || !startsBlock(at(i)))) body.push(at(i++).replace(QUOTE, ""));
      blocks.push({ type: "quote", children: parseBlocks(body) });
      continue;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      const marker = item[2] ?? "-";
      const ordered = /\d/.test(marker);
      const indent = (item[1] ?? "").length;
      const items: string[][] = [];
      while (i < lines.length) {
        const next = at(i);
        const current = LIST_ITEM.exec(next);
        if (current && (current[1] ?? "").length <= indent + 1) {
          if (/\d/.test(current[2] ?? "") !== ordered) break;
          items.push([current[3] ?? ""]);
          i += 1;
          continue;
        }
        if (!next.trim()) {
          // A blank line ends the list unless the next line continues it (indented, or a sibling item).
          const following = at(i + 1);
          const sibling = LIST_ITEM.exec(following);
          if (/^\s{2,}\S/.test(following) || (sibling && (sibling[1] ?? "").length === indent)) {
            items.at(-1)?.push("");
            i += 1;
            continue;
          }
          break;
        }
        if (/^\s{2,}/.test(next) || !startsBlock(next)) {
          items.at(-1)?.push(next.replace(/^\s{1,4}/, ""));
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", ordered, start: ordered ? Number.parseInt(marker, 10) : 1, items: items.map(parseBlocks) });
      continue;
    }

    const divider = at(i + 1);
    if (line.includes("|") && TABLE_DIVIDER.test(divider) && divider.includes("-")) {
      const head = splitRow(line);
      const align = splitRow(divider).map((cell) => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        return left && right ? "center" : right ? "right" : left ? "left" : null;
      });
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && at(i).trim() && at(i).includes("|")) {
        const cells = splitRow(at(i++));
        rows.push(head.map((_, index) => parseInline(cells[index] ?? "")));
      }
      blocks.push({ type: "table", align, head: head.map(parseInline), rows });
      continue;
    }

    const body: string[] = [];
    while (i < lines.length && at(i).trim() && (body.length === 0 || !startsBlock(at(i)))) body.push(at(i++));
    blocks.push({ type: "paragraph", children: parseInline(body.join("\n")) });
  }
  return blocks;
}

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]*?\S)\*\*(?!\*)|__(?=\S)([\s\S]*?\S)__|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(?<![\w])_(?=\S)([\s\S]*?\S)_(?![\w])|\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>()（）。，；、]+[^\s<>()（）。，；、.,;:!?'"])|( {2,}|\\)\n|\\([\\`*_{}[\]()#+\-.!|~>])/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  const pushText = (value: string) => {
    if (!value) return;
    const prev = out.at(-1);
    if (prev?.type === "text") prev.text += value;
    else out.push({ type: "text", text: value });
  };
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    pushText(text.slice(last, index));
    last = index + match[0].length;
    const [, , code, strong, strongUnderscore, del, em, emUnderscore, label, href, angle, bare, hardBreak, escaped] = match;
    if (code !== undefined) out.push({ type: "code", text: code.length > 1 && code.startsWith(" ") && code.endsWith(" ") ? code.slice(1, -1) : code });
    else if (strong !== undefined || strongUnderscore !== undefined) out.push({ type: "strong", children: parseInline(strong ?? strongUnderscore ?? "") });
    else if (del !== undefined) out.push({ type: "del", children: parseInline(del) });
    else if (em !== undefined || emUnderscore !== undefined) out.push({ type: "em", children: parseInline(em ?? emUnderscore ?? "") });
    else if (label !== undefined) {
      const safe = safeHref(href ?? "");
      if (safe) out.push({ type: "link", href: safe, children: parseInline(label) });
      else pushText(match[0]);
    } else if (angle !== undefined || bare !== undefined) {
      const url = angle ?? bare ?? "";
      out.push({ type: "link", href: url, children: [{ type: "text", text: url }] });
    } else if (hardBreak !== undefined) out.push({ type: "br" });
    else if (escaped !== undefined) pushText(escaped);
  }
  pushText(text.slice(last));
  return out;
}
