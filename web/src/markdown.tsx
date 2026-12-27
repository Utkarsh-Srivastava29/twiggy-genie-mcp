import { Fragment, type ReactNode } from "react";

/** Tiny, safe markdown subset for chat bubbles: **bold**, bullet and numbered lists, paragraphs. Never renders HTML. */
function inline(text: string, key: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((p, i) =>
    p.startsWith("**") && p.endsWith("**") ? <strong key={`${key}-${i}`}>{p.slice(2, -2)}</strong> : <Fragment key={`${key}-${i}`}>{p}</Fragment>,
  );
}

type Block = { kind: "p" | "ul" | "ol"; lines: string[] };

function toBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      blocks.push({ kind: "p", lines: [] });
      continue;
    }
    const kind: Block["kind"] = /^\s*[-*] /.test(line) ? "ul" : /^\s*\d+\. /.test(line) ? "ol" : "p";
    const content = kind === "ul" ? line.replace(/^\s*[-*] /, "") : kind === "ol" ? line.replace(/^\s*\d+\. /, "") : line;
    const last = blocks[blocks.length - 1];
    if (last && last.kind === kind && (kind !== "p" || last.lines.length)) last.lines.push(content);
    else blocks.push({ kind, lines: [content] });
  }
  return blocks.filter((b) => b.lines.length);
}

export function Markdown({ text }: { text: string }) {
  return (
    <>
      {toBlocks(text).map((b, bi) => {
        if (b.kind === "ul") return <ul key={bi}>{b.lines.map((l, i) => <li key={i}>{inline(l, `${bi}-${i}`)}</li>)}</ul>;
        if (b.kind === "ol") return <ol key={bi}>{b.lines.map((l, i) => <li key={i}>{inline(l, `${bi}-${i}`)}</li>)}</ol>;
        return (
          <p key={bi}>
            {b.lines.map((l, i) => (
              <Fragment key={i}>
                {i > 0 && <br />}
                {inline(l, `${bi}-${i}`)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
}
