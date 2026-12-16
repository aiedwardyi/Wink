import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees";
import { Check, Copy, WrapText } from "lucide-react";
import "./OpeningMarkdown.css";

export const OpeningMarkdown = createContext(false);

const icons = createFileTreeIconResolver({ set: "complete", colored: true });
const extensions: Record<string, string> = { typescript: "ts", javascript: "js", python: "py", rust: "rs", markdown: "md", bash: "sh" };

export function FileBadge({ path }: { path: string }) {
  const icon = icons.resolveIcon("file-tree-icon-file", path);
  useLayoutEffect(() => {
    if (!document.querySelector("svg[data-icon-sprite]")) {
      document.body.insertAdjacentHTML("beforeend", getBuiltInSpriteSheet("complete"));
    }
  }, []);
  return <svg data-pierre-icon={icon.name} data-icon-token={icon.token} width="14" height="14" viewBox={icon.viewBox ?? "0 0 16 16"} aria-hidden>
    <use href={"#" + icon.name} />
  </svg>;
}

// The same pinned page modules as the screen asset route. Load only the
// tokenizer and its registered themes, without mounting the page's UI.
type PageHighlighter = {
  themeResolver: { resolveThemes(themes: string[]): Promise<unknown> };
  codeToHtml(code: string, options: { lang: string; theme: string }): string;
};
async function loadCodeThemes() {
  const assets = "/api/t3/screen/assets/";
  const [{ HighlightsHighlighter }, { n: themes }] = await Promise.all([
    import(/* @vite-ignore */ assets + "highlights-DkT8CEFO.js"),
    import(/* @vite-ignore */ assets + "diffRendering-C4CKImKg.js"),
  ]);
  const highlighter: PageHighlighter = new HighlightsHighlighter();
  await highlighter.themeResolver.resolveThemes([themes.light, themes.dark]);
  return { highlighter, themes };
}

let codeThemes: ReturnType<typeof loadCodeThemes> | undefined;

export async function highlightPageCode(code: string, language: string, scheme: "light" | "dark") {
  const { highlighter, themes } = await (codeThemes ??= loadCodeThemes().catch(error => {
    codeThemes = undefined;
    throw error;
  }));
  return highlighter.codeToHtml(code, { lang: language || "text", theme: themes[scheme] });
}

export function PageCode({ code, lang, html, copy, copied }: {
  code: string; lang: string; html: { __html: string }; copy: () => void; copied: boolean;
}) {
  const [wrap, setWrap] = useState(true);
  return (
    <div className="chat-markdown-codeblock" data-language={lang} data-wrap={wrap}>
      <div className="chat-markdown-codeblock-header">
        <span title={lang}><FileBadge path={"file." + (extensions[lang] ?? lang)} /></span>
        <span role="toolbar">
          <button type="button" onClick={() => setWrap(!wrap)} aria-pressed={wrap} aria-label={wrap ? "Disable line wrap" : "Enable line wrap"}><WrapText size={12} /></button>
          <button type="button" onClick={copy} aria-label="Copy code">{copied ? <Check size={12} /> : <Copy size={12} />}</button>
        </span>
      </div>
      {html.__html ? <div className="chat-markdown-shiki" dangerouslySetInnerHTML={html} /> : <pre><code>{code}</code></pre>}
    </div>
  );
}

export function MarkdownTable({ children }: { children?: ReactNode }) {
  const opening = useContext(OpeningMarkdown);
  const table = useRef<HTMLTableElement>(null);
  const body = <div className="overflow-x-auto">
    <table ref={table} className="w-full border-collapse text-[13.5px]">{children}</table>
  </div>;
  if (!opening) return body;
  return <div>
    {body}
    <div className="chat-table-footer">
      <button type="button" data-table-copy aria-label="Copy table" onClick={() => void navigator.clipboard?.writeText(table.current?.innerText ?? "")}><Copy size={12} /></button>
    </div>
  </div>;
}
