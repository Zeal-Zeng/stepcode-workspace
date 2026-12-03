import { memo, useMemo, type ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "./parseMarkdown";

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text": return node.text;
      case "code": return <code key={index}>{node.text}</code>;
      case "strong": return <strong key={index}>{renderInline(node.children)}</strong>;
      case "em": return <em key={index}>{renderInline(node.children)}</em>;
      case "del": return <del key={index}>{renderInline(node.children)}</del>;
      case "link": return <a key={index} href={node.href} target="_blank" rel="noopener noreferrer">{renderInline(node.children)}</a>;
      case "br": return <br key={index} />;
    }
  });
}

function renderBlocks(blocks: Block[]): ReactNode[] {
  return blocks.map((block, index) => {
    switch (block.type) {
      case "heading": {
        const Tag = `h${Math.min(block.level + 2, 6)}` as "h3";
        return <Tag key={index}>{renderInline(block.children)}</Tag>;
      }
      case "paragraph": return <p key={index}>{renderInline(block.children)}</p>;
      case "code":
        return (
          <pre key={index} data-lang={block.lang || undefined}><code>{block.text}</code></pre>
        );
      case "quote": return <blockquote key={index}>{renderBlocks(block.children)}</blockquote>;
      case "list": {
        const items = block.items.map((item, itemIndex) => <li key={itemIndex}>{renderBlocks(item)}</li>);
        return block.ordered
          ? <ol key={index} start={block.start === 1 ? undefined : block.start}>{items}</ol>
          : <ul key={index}>{items}</ul>;
      }
      case "table":
        return (
          <div key={index} className="md-table">
            <table>
              <thead><tr>{block.head.map((cell, cellIndex) => <th key={cellIndex} style={{ textAlign: block.align[cellIndex] ?? undefined }}>{renderInline(cell)}</th>)}</tr></thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex} style={{ textAlign: block.align[cellIndex] ?? undefined }}>{renderInline(cell)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "hr": return <hr key={index} />;
    }
  });
}

/** Renders chat Markdown as React elements; raw HTML is never interpreted. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="md">{renderBlocks(blocks)}</div>;
});
