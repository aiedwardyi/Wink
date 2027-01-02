import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { Component, Fragment, memo, useState, type ReactNode } from "react";
import { webLinks } from "@/lib/web-links";
import type { VisitorFile } from "../../shared/visitors";
import { isPicture, Picture, WebLink } from "./parts";
import type { Room } from "./room";
import type { Shown } from "./Viewer";
import { say } from "./words";

type Node = {
  type: string; value?: string; url?: string; alt?: string | null; depth?: number; ordered?: boolean | null; start?: number | null; checked?: boolean | null;
  lang?: string | null; align?: (string | null)[] | null; identifier?: string; children?: Node[];
};

/** Only the web: an address with any other scheme stays words. */
export function webHref(url: string | undefined): string | null {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/** Words with their web addresses as links, and nothing else in them. */
export function Plain({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const link of webLinks(text)) {
    parts.push(text.slice(from, link.start), <WebLink key={link.start} href={link.href}>{link.text}</WebLink>);
    from = link.start + link.text.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => void navigator.clipboard?.writeText(code).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1_200);
  }, () => {});
  return (
    <div className="code">
      <pre tabIndex={0}><code>{code}</code></pre>
      <button type="button" onClick={copy}>{say(copied ? "copied" : "copy")}</button>
    </div>
  );
}

interface Reading { root: Node; defined: ReadonlyMap<string, string> }
/** A picture of the line where its words show it, or null. */
type Shows = (node: Node) => ReactNode;

function draw(node: Node, defined: Reading["defined"], shows: Shows): ReactNode {
  const inside = () => node.children?.map((child, i) => <Fragment key={i}>{draw(child, defined, shows)}</Fragment>);
  const link = (url: string | undefined, words: ReactNode) => {
    const href = webHref(url);
    return href ? <WebLink href={href}>{words}</WebLink> : words;
  };
  switch (node.type) {
    case "text": return <Plain text={node.value ?? ""} />;
    case "paragraph": return <p>{inside()}</p>;
    case "heading": return <p className="heading" role="heading" aria-level={Math.min(6, (node.depth ?? 1) + 2)} data-depth={node.depth}>{inside()}</p>;
    case "strong": return <strong>{inside()}</strong>;
    case "emphasis": return <em>{inside()}</em>;
    case "delete": return <del>{inside()}</del>;
    case "inlineCode": return <code>{node.value}</code>;
    case "code": return <CodeBlock code={node.value ?? ""} />;
    case "blockquote": return <blockquote>{inside()}</blockquote>;
    case "list": return node.ordered ? <ol start={node.start ?? 1}>{inside()}</ol> : <ul>{inside()}</ul>;
    case "listItem": return typeof node.checked === "boolean"
      ? <li className="task"><input type="checkbox" checked={node.checked} readOnly disabled />{inside()}</li>
      : <li>{inside()}</li>;
    case "table": return (
      <div className="table" tabIndex={0}>
        <table>
          <thead>{row(node.children?.[0], "th", node.align)}</thead>
          <tbody>{node.children?.slice(1).map((each, i) => <Fragment key={i}>{row(each, "td", node.align)}</Fragment>)}</tbody>
        </table>
      </div>
    );
    case "thematicBreak": return <hr />;
    case "break": return <br />;
    // The text of the link holds no second link.
    case "link": return webHref(node.url) ? link(node.url, words(node)) : inside();
    case "linkReference": {
      const url = defined.get(node.identifier ?? "");
      return webHref(url) ? link(url, words(node)) : inside();
    }
    // Never loaded: the address would tell a stranger's server who reads here.
    case "image": return shows(node) ?? link(node.url, node.alt || node.url);
    case "imageReference": return shows(node) ?? link(defined.get(node.identifier ?? ""), node.alt);
    case "html": return node.value;
    case "definition": return null;
    case "footnoteReference": return <sup>{node.identifier}</sup>;
    case "footnoteDefinition": return <div className="footnote"><sup>{node.identifier}</sup>{inside()}</div>;
    default: return node.children ? inside() : node.value ?? null;
  }

  function row(cells: Node | undefined, Cell: "th" | "td", align: Node["align"]) {
    return <tr>{cells?.children?.map((cell, i) => <Cell key={i} data-align={align?.[i] ?? undefined}>{cell.children?.map((child, j) => <Fragment key={j}>{draw(child, defined, shows)}</Fragment>)}</Cell>)}</tr>;
  }
}

const words = (node: Node): string => node.value ?? node.alt ?? node.children?.map(words).join("") ?? "";

function read(text: string): Reading {
  const root = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as Node;
  const defined = new Map<string, string>();
  const walk = (node: Node) => {
    if (node.type === "definition" && node.identifier && node.url) defined.set(node.identifier, node.url);
    node.children?.forEach(walk);
  };
  walk(root);
  return { root, defined };
}

/** The name behind an address on somebody's PC: its last part, as the room's copy has it. */
function nameAt(address: string): string {
  const name = address.split(/[\\/]/).pop()!;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function placed({ root, defined }: Reading, files: readonly VisitorFile[]): Map<Node, VisitorFile> {
  const places = new Map<Node, VisitorFile>();
  const left = files.filter(isPicture);
  const walk = (node: Node) => {
    const address = /^(image|link)/.test(node.type) ? node.url ?? defined.get(node.identifier ?? "") : undefined;
    // The words of a web link stay words.
    if (webHref(address)) return;
    if (address && node.type.startsWith("image")) {
      const at = left.findIndex((file) => file.name === nameAt(address));
      const file = at < 0 ? [...places.values()].find((each) => each.name === nameAt(address)) : left.splice(at, 1)[0];
      if (file) places.set(node, file);
    }
    node.children?.forEach(walk);
  };
  walk(root);
  return places;
}

/** The files that stand nowhere in the words. */
export function besideWords(text: string, files: readonly VisitorFile[]): readonly VisitorFile[] {
  const within = files.some(isPicture) ? new Set(placed(read(text), files).values()) : null;
  return within ? files.filter((file) => !within.has(file)) : files;
}

interface Words { text: string; files?: readonly VisitorFile[]; room: Room; onShow: (shown: Shown) => void }

function Drawn({ text, files = [], room, onShow }: Words) {
  const reading = read(text);
  const places = placed(reading, files);
  const shows: Shows = (node) => {
    const file = places.get(node);
    return file ? <Picture file={file} room={room} onShow={onShow} alt={node.alt || undefined} /> : null;
  };
  return <>{reading.root.children?.map((node, i) => <Fragment key={i}>{draw(node, reading.defined, shows)}</Fragment>)}</>;
}

/** A reply the reader trips over shows as its plain words. */
class Safe extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p className="plain">{this.props.text}</p> : this.props.children;
  }
}

export const Markdown = memo(function Markdown(words: Words) {
  return <div className="md"><Safe text={words.text}><Drawn {...words} /></Safe></div>;
});
