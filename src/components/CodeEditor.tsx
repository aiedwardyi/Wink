import { useEffect, useRef } from "react";
import * as monaco from "monaco-editor-core/esm/vs/editor/editor.api.js";
import "monaco-editor-core/esm/vs/editor/browser/coreCommands.js";
import "monaco-editor-core/esm/vs/editor/contrib/bracketMatching/browser/bracketMatching.js";
import "monaco-editor-core/esm/vs/editor/contrib/clipboard/browser/clipboard.js";
import "monaco-editor-core/esm/vs/editor/contrib/comment/browser/comment.js";
import "monaco-editor-core/esm/vs/editor/contrib/contextmenu/browser/contextmenu.js";
import "monaco-editor-core/esm/vs/editor/contrib/cursorUndo/browser/cursorUndo.js";
import "monaco-editor-core/esm/vs/editor/contrib/find/browser/findController.js";
import "monaco-editor-core/esm/vs/editor/contrib/folding/browser/folding.js";
import "monaco-editor-core/esm/vs/editor/contrib/indentation/browser/indentation.js";
import "monaco-editor-core/esm/vs/editor/contrib/linesOperations/browser/linesOperations.js";
import "monaco-editor-core/esm/vs/editor/contrib/multicursor/browser/multicursor.js";
import "monaco-editor-core/esm/vs/editor/contrib/wordOperations/browser/wordOperations.js";
import "monaco-editor-core/esm/vs/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js";
import "monaco-editor-core/esm/vs/base/browser/ui/codicons/codiconStyles.js";
import { shikiToMonaco } from "@shikijs/monaco";
import { bundledLanguages, createHighlighter, type BundledLanguage } from "shiki";
import { editFile, fileText, watchFileText } from "@/lib/file-drafts";
import { fileLang } from "@/lib/shiki-lang";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import "./CodeEditor.css";

const LF = monaco.editor.EndOfLinePreference.LF;
const PLAIN = "plaintext";
// Lines colored before the first paint, about a screen.
const FIRST_LINES = 60;
const KEPT = 12;

// A tab left with its chat, or shut, keeps its undo and place for the next look.
const left = new Map<string, { model: monaco.editor.ITextModel; view: monaco.editor.ICodeEditorViewState | null }>();

const BRACKETS: monaco.languages.CharacterPair[] = [["{", "}"], ["[", "]"], ["(", ")"]];
const QUOTES: monaco.languages.CharacterPair[] = [['"', '"'], ["'", "'"], ["`", "`"]];
const MARKUP = "astro html md mdx svelte vue xml";
const COMMENTS: [string, monaco.languages.CommentRule][] = [
  ["c cc cjs cpp cs cts dart go groovy h hpp java js json json5 jsonc jsx kt kts less mjs mts php proto rs sass scala scss sol swift ts tsx zig", { lineComment: "//", blockComment: ["/*", "*/"] }],
  ["bash cmake conf docker dockerfile env gitignore graphql ini make makefile perl pl ps1 py r rb sh toml yaml yml zsh", { lineComment: "#" }],
  ["elm hs lua sql", { lineComment: "--" }],
  ["css", { blockComment: ["/*", "*/"] }],
  [MARKUP, { blockComment: ["<!--", "-->"] }],
];

let theme = "dark-plus";
const shiki = createHighlighter({ themes: ["dark-plus", "light-plus"], langs: [] }).then(made => {
  shikiToMonaco(made, monaco);
  monaco.editor.setTheme(theme);
  return made;
});
const langs = new Map<BundledLanguage, Promise<string>>();

async function load(lang: BundledLanguage): Promise<string> {
  const made = await shiki;
  await made.loadLanguage(lang);
  const listed = (ids: string) => ids.split(" ").includes(lang);
  monaco.languages.register({ id: lang });
  monaco.languages.setLanguageConfiguration(lang, {
    brackets: BRACKETS,
    autoClosingPairs: [...BRACKETS, ...listed(MARKUP) ? [] : QUOTES].map(([open, close]) => ({ open, close, notIn: ["string", "comment"] })),
    surroundingPairs: [...BRACKETS, ...QUOTES].map(([open, close]) => ({ open, close })),
    comments: COMMENTS.find(([ids]) => listed(ids))?.[1],
  });
  shikiToMonaco(made, monaco);
  monaco.editor.setTheme(theme);
  return lang;
}

async function langOf(path: string): Promise<string> {
  const lang = fileLang(path, bundledLanguages);
  if (!lang) return shiki.then(() => PLAIN, () => PLAIN);
  if (!langs.has(lang)) langs.set(lang, load(lang).catch(() => PLAIN));
  return langs.get(lang) ?? PLAIN;
}

const cuts = (text: string, at: number) => /[\udc00-\udfff]/.test(text.charAt(at)) && /[\ud800-\udbff]/.test(text.charAt(at - 1));

/** Puts in only what differs, so the cursor and scroll stay and an undo brings the old text back. */
function replace(model: monaco.editor.ITextModel, text: string) {
  const old = model.getValue(LF);
  if (old === text) return;
  const most = Math.min(old.length, text.length);
  let start = 0;
  while (start < most && old[start] === text[start]) start++;
  if (cuts(old, start) || cuts(text, start)) start--;
  let end = 0;
  while (end < most - start && old.at(-1 - end) === text.at(-1 - end)) end++;
  if (cuts(old, old.length - end) || cuts(text, text.length - end)) end--;
  model.pushStackElement();
  model.pushEditOperations(null, [{ range: monaco.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(old.length - end)), text: text.slice(start, text.length - end) }], () => null);
  model.pushStackElement();
}

// Set on a model itself, this is lost as the first editor opens; models take it from the flat key.
const PLAIN_BRACKETS = { "bracketPairColorization.enabled": false };

// Ctrl+K is the app's palette, not the first half of Monaco's chords.
monaco.editor.addKeybindingRule({ keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK, command: null });

function open(box: HTMLElement, src: string, path: string, lang: string) {
  const was = left.get(src);
  left.delete(src);
  const model = was?.model ?? monaco.editor.createModel(fileText(src), lang);
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  let loading = false;
  const show = () => {
    loading = true;
    replace(model, fileText(src));
    loading = false;
  };
  show();
  monaco.editor.colorizeModelLine(model, Math.min(FIRST_LINES, model.getLineCount()));
  const editor = monaco.editor.create(box, {
    model,
    ariaLabel: path,
    automaticLayout: true,
    ...PLAIN_BRACKETS,
    // the app's shortcuts know a textarea as a place to type
    editContext: false,
    fontFamily: getComputedStyle(box).fontFamily,
    fontSize: 12,
    lineHeight: 20,
    glyphMargin: false,
    lineDecorationsWidth: 7,
    lineNumbersMinChars: 5,
    minimap: { enabled: false },
    overviewRulerLanes: 0,
    padding: { top: 6, bottom: 12 },
    renderLineHighlight: "none",
    scrollBeyondLastLine: false,
    unusualLineTerminators: "off",
    wordWrap: "on",
  });
  if (was?.view) editor.restoreViewState(was.view);
  const typing = model.onDidChangeContent(() => { if (!loading) editFile(src, model.getValue(LF)); });
  const unwatch = watchFileText(src, show);
  // Escape is the editor's own here; past it the pane would close.
  const stay = (event: KeyboardEvent) => { if (event.key === "Escape") event.stopPropagation(); };
  box.addEventListener("keydown", stay);
  editor.render(true);
  return () => {
    left.set(src, { model, view: editor.saveViewState() });
    for (const [key, old] of left) {
      if (left.size <= KEPT) break;
      left.delete(key);
      old.model.dispose();
    }
    box.removeEventListener("keydown", stay);
    unwatch();
    typing.dispose();
    editor.dispose();
  };
}

export default function CodeEditor({ src, path, onReady }: { src: string; path: string; onReady: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const skin = useSkin();
  const ready = useRef(onReady);
  ready.current = onReady;

  useEffect(() => {
    let close: (() => void) | undefined;
    let gone = false;
    void langOf(path).then(lang => {
      if (gone || !box.current) return;
      close = open(box.current, src, path, lang);
      ready.current();
    });
    return () => {
      gone = true;
      close?.();
    };
  }, [src, path]);

  useEffect(() => {
    theme = LIGHT_SKIN_IDS.has(skin) ? "light-plus" : "dark-plus";
    void shiki.then(() => monaco.editor.setTheme(theme));
  }, [skin]);

  return <div ref={box} className="code-editor" />;
}
