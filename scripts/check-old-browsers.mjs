import ts from "typescript";
import { location, parseSource, readSource, runCheck, testFile, trackedFiles, walk } from "./repo-check.mjs";

// The oldest browsers Wink runs in: Safari 16.4 and Chrome 111. The types know every newer call too, so they stay silent.
const members = {
  checkVisibility: "a.checkVisibility?.(), or getClientRects().length",
  requestIdleCallback: "window.requestIdleCallback?.(), with a setTimeout for Safari",
  startViewTransition: "document.startViewTransition?.(), and make the change without it",
  showPopover: "an element of your own above the page",
  hidePopover: "an element of your own above the page",
  togglePopover: "an element of your own above the page",
  caretPositionFromPoint: "document.caretPositionFromPoint?.(), then caretRangeFromPoint()",
  moveBefore: "insertBefore()",
  setHTMLUnsafe: "innerHTML",
  getHTML: "innerHTML",
  requestClose: "close()",
};
const statics = {
  "URL.parse": "new URL() in a try",
  "URL.canParse": "new URL() in a try",
  "AbortSignal.any": "one AbortController that both sides abort",
  "ReadableStream.from": "new ReadableStream()",
};

const inner = (node) => ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) ? inner(node.expression) : node;
const asked = (node) => ts.isPropertyAccessExpression(node) && !(ts.isCallExpression(node.parent) && node.parent.expression === node);

/** The browser may lack it, and the code around the call asks for it first. */
function guarded(call, name) {
  if (call.questionDotToken) return true;
  for (let around = call.parent; around; around = around.parent) {
    if (!ts.isFunctionLike(around)) continue;
    let found = false;
    walk(around, (node) => { if (asked(node) && node.name.text === name) found = true; });
    if (found) return true;
  }
  return false;
}

export function oldBrowserHits(file, text) {
  const source = parseSource(file, text);
  const queries = new Set();
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isNewExpression(inner(node.initializer)) &&
      inner(node.initializer).expression.getText(source) === "URLSearchParams") queries.add(node.name.text);
  });
  const hits = [];
  const hit = (node, name, use) => hits.push({ file, line: location(source, node), name, use });
  walk(source, (node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "size") {
      const from = inner(node.expression);
      if (ts.isIdentifier(from) ? queries.has(from.text) : ts.isPropertyAccessExpression(from) && from.name.text === "searchParams") {
        hit(node, "URLSearchParams.size", "toString()");
      }
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const { name: { text: name } } = node.expression;
    const whole = node.expression.getText(source).replace(/^(?:window|globalThis|self)\./, "");
    const use = Object.hasOwn(statics, whole) ? statics[whole] : Object.hasOwn(members, name) ? members[name] : undefined;
    if (use && !guarded(node, name)) hit(node, Object.hasOwn(statics, whole) ? whole : name, use);
  });
  return hits;
}

export function checkOldBrowsers(files = trackedFiles(/^(?:src|shared)\/.+\.tsx?$/).filter((file) => !testFile.test(file)), read = readSource) {
  return files.flatMap((file) => oldBrowserHits(file, read(file)))
    .map((hit) => `${hit.file}:${hit.line}: ${hit.name} is missing in Safari 16.4 or Chrome 111, which Wink still runs in; use ${hit.use}`);
}

runCheck(import.meta.url, checkOldBrowsers);
