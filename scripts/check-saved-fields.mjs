import ts from "typescript";
import { walk } from "./repo-check.mjs";

const callName = (call) => {
  const callee = call.expression;
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
};

function owner(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
}

// Associate a field with its state setter even if the input occurs below the save function.
export function checkSavedFields(source, report) {
  const fields = new Map();
  const waits = new Map();
  const bindings = new Map();
  const calls = [];
  const wrappers = new Map();
  walk(source, (node) => {
    if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) && node.name.getText(source) === "replyToId") {
      let value = node.initializer;
      while (value && ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) value = value.right;
      if (value && ts.isPropertyAccessExpression(value) && value.questionDotToken && ["id", "roomEntryId"].includes(value.name.text)) {
        report(node, "a quoted row can be outside the current page, fall back to replyDraft(threadId)");
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)) {
      const [value, setter] = node.name.elements;
      if (value?.name && setter?.name) {
        const fn = owner(node);
        if (!bindings.has(fn)) bindings.set(fn, new Map());
        bindings.get(fn).set(value.name.getText(source), setter.name.getText(source));
      }
    }
    if (ts.isAwaitExpression(node)) {
      const fn = owner(node);
      if (!waits.has(fn)) waits.set(fn, node.pos);
    }
    if (ts.isCallExpression(node)) {
      calls.push(node);
      const fn = owner(node);
      if (fn && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        const scope = owner(fn);
        if (!wrappers.has(scope)) wrappers.set(scope, new Map());
        const byName = wrappers.get(scope);
        if (!byName.has(fn.parent.name.text)) byName.set(fn.parent.name.text, new Set());
        byName.get(fn.parent.name.text).add(callName(node));
      }
    }
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    if (!["input", "textarea", "FitTextarea", "WorkingFolderField"].includes(node.tagName.getText(source))) return;
    const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
    if (attrs.some((a) => ["disabled", "readOnly"].includes(a.name.text) && /saving|busy|joining/.test(a.getText(source)))) return;
    const fn = owner(node);
    const setters = fields.get(fn) ?? new Set();
    fields.set(fn, setters);
    for (const attr of attrs) {
      if (attr.name.text !== "value" || !attr.initializer) continue;
      const value = attr.initializer.expression;
      if (value && ts.isIdentifier(value)) {
        setters.add("set" + value.text[0].toUpperCase() + value.text.slice(1));
        const setter = bindings.get(fn)?.get(value.text);
        if (setter) setters.add(setter);
      }
    }
    for (const attr of attrs) {
      if (attr.name.text !== "onChange" && attr.name.text !== "onInput") continue;
      walk(attr, (part) => {
        if (!ts.isIdentifier(part) || !/^set[A-Z]/.test(part.text)) return;
        if (ts.isCallExpression(part.parent) && !part.parent.arguments.some((arg) => ts.isPropertyAccessExpression(arg) && arg.name.text === "value") && !ts.isPropertyAssignment(owner(part)?.parent ?? part)) return;
        setters.add(part.text);
      });
    }
  });
  for (const call of calls) {
    const name = callName(call);
    if (!name) continue;
    const drops = name === "setDraft" && call.arguments[1]?.kind === ts.SyntaxKind.NullKeyword;
    let late = false;
    const passed = ["then", "catch", "finally"].includes(name)
      ? call.arguments.filter(ts.isIdentifier).map((arg) => arg.text) : [];
    for (let fn = owner(call); fn; fn = owner(fn)) {
      const outer = fn.parent;
      const context = ts.isCallExpression(outer) ? callName(outer) : "";
      if (context === "settle") break;
      const callback = ts.isPropertyAssignment(outer) && /^(?:onSuccess|onError|onSaved|onDone)$/.test(outer.name.getText(source));
      if ((waits.has(fn) && call.end > waits.get(fn)) || callback || ["then", "catch", "finally", "onSpeechTranscript"].includes(context)) late = true;
      const releases = ts.isBinaryExpression(outer) && ts.isPropertyAccessExpression(outer.left) && outer.left.name.text === "releaseCard";
      if (drops || (releases && name === "patchMessage")) {
        report(call);
        break;
      }
      const setters = fields.get(fn);
      if ((!late && !passed.length) || !setters) continue;
      const resets = (n) => setters.has(n) || ["editText", "close", "onClose"].includes(n);
      const unsafe = (n) => resets(n) || Array.from(wrappers.get(fn)?.get(n) ?? []).some(resets);
      if ((late && unsafe(name)) || passed.some(unsafe)) report(call);
      break;
    }
  }
}
