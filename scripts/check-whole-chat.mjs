import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { location, parseSource, readSource, runCheck, testFile, trackedFiles, walk } from "./repo-check.mjs";

// messagesFor and activePath load every line of a chat on the thread that serves the app: 75 s for one of 608,000 lines, to find a single one.
const allowedUrl = new URL("./whole-chat-finds.json", import.meta.url);
const reads = /^(?:messagesFor|activePath)$/;
const picks = /^(?:find|findLast|findIndex|findLastIndex|some|at|includes)$/;
const passes = /^(?:reverse|toReversed|slice|filter)$/;
// Each answers with one line out of the rows it is handed.
const finders = /^(?:askCard|settledAsk|scanQuestion|questionAnsweredBy|acceptedSendMatch|lastUserInstruction|pathRows)$/;

const isRead = (node) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && reads.test(node.expression.name.text);

/** The rows end in one line: `rows` is the read itself or a variable that holds it. */
function findsOne(rows) {
  for (let node = rows; ;) {
    const { parent } = node;
    if (ts.isCallExpression(parent) && parent.expression !== node) return finders.test(parent.expression.getText());
    if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent)) {
      if (picks.test(parent.name.text)) return true;
      if (!passes.test(parent.name.text)) return false;
      node = parent.parent;
    } else if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isSpreadElement(parent) || ts.isArrayLiteralExpression(parent)) node = parent;
    else return false;
  }
}

/** The variable that holds the rows, also behind a condition. */
function holder(read) {
  let node = read;
  while (ts.isBinaryExpression(node.parent) || ts.isConditionalExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
  return ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent : undefined;
}

const unbounded = /^(?:undefined|null|NaN|-?(?:Infinity|Number\.(?:POSITIVE_INFINITY|NEGATIVE_INFINITY|MAX_SAFE_INTEGER)))$/;

function reachesPage(node, seen = new Set(), messages = false) {
  if (seen.has(node)) return false;
  seen.add(node);
  const { parent } = node;
  if (ts.isCallExpression(parent)) {
    const name = parent.expression.getText();
    if (name === "Array.from" || name === "Promise.all" || parent.expression === node) return reachesPage(parent, seen, messages);
    return /(?:^|\.)(?:json|broadcast)$/.test(name);
  }
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(parent.left) && parent.left.name.text === "messages") return true;
  if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent)) {
    const call = parent.parent;
    if (/^(?:filter|map|flatMap|reverse|toReversed|sort|toSorted|concat)$/.test(parent.name.text) ||
      (parent.name.text === "slice" &&
        (!call.arguments[0]?.getText().startsWith("-") || unbounded.test(call.arguments[0].getText())) &&
        (call.arguments.length < 2 || unbounded.test(call.arguments[1].getText()) || call.arguments[1].getText() === `${node.getText()}.length`))) return reachesPage(call, seen, messages);
  }
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    let sent = false;
    walk(parent.parent.parent.parent, (use) => {
      if (ts.isIdentifier(use) && use !== parent.name && use.text === parent.name.text) sent ||= reachesPage(use, seen, messages);
    });
    return sent;
  }
  if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) {
    return reachesPage(parent.parent, seen, messages || parent.name.getText() === "messages");
  }
  if (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) || ts.isBinaryExpression(parent) ||
    ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) ||
    ts.isObjectLiteralExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent)) return reachesPage(parent, seen, messages);
  if (!messages) {
    const owner = ts.isReturnStatement(parent) ? parent.parent.parent : parent;
    if (ts.isArrowFunction(owner) || ts.isFunctionExpression(owner)) return reachesPage(owner, seen);
    if (ts.isFunctionDeclaration(owner) && owner.name) {
      let sent = false;
      walk(owner.parent, (use) => {
        if (ts.isCallExpression(use) && use.expression.getText() === owner.name.text) sent ||= reachesPage(use, seen);
      });
      return sent;
    }
    return false;
  }
  if (ts.isReturnStatement(parent)) {
    const owner = parent.parent.parent;
    // Folder sync needs a complete local copy.
    return !(ts.isArrowFunction(owner) && ts.isPropertyAssignment(owner.parent) && owner.parent.name.getText() === "local");
  }
  return ts.isArrowFunction(parent);
}

function unboundedPages(file, text) {
  if (!/(?:messagesFor|activePath|wholeChat|messagePage)\s*\(/.test(text)) return [];
  const source = parseSource(file, text);
  const hits = [];
  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = ts.isIdentifier(node.expression) && node.expression.text;
    if (name === "wholeChat" || (name === "messagePage" && (!node.arguments[1] || unbounded.test(node.arguments[1].getText()))) ||
      (isRead(node) && reachesPage(node))) {
      hits.push(`${file}:${location(source, node)}: sending a whole chat to a page. Use newestChatPage(threadId) or messagePage with a limit`);
    }
  });
  return hits;
}

/** The named function around a read, or "top level". */
function callerOf(read) {
  for (let node = read.parent; node; node = node.parent) {
    if (!ts.isFunctionLike(node)) continue;
    if (ts.isConstructorDeclaration(node)) return "constructor";
    const { name } = node.name ? node : ts.isPropertyAssignment(node.parent) || ts.isVariableDeclaration(node.parent) || ts.isPropertyDeclaration(node.parent) ? node.parent : node;
    if (name) return name.getText();
  }
  return "top level";
}

export function wholeChatFinds(file, text) {
  if (!text.includes("messagesFor(") && !text.includes("activePath(")) return [];
  const source = parseSource(file, text);
  const hits = [];
  walk(source, (node) => {
    if (!isRead(node)) return;
    const held = holder(node);
    let one = findsOne(node);
    // a variable's scope is the block its declaration stands in
    if (held) walk(held.parent.parent.parent, (use) => { one ||= ts.isIdentifier(use) && use !== held.name && use.text === held.name.text && findsOne(use); });
    if (one) hits.push({ file, line: location(source, node.expression.name), caller: callerOf(node) });
  });
  return hits;
}

const readAllowed = () => JSON.parse(readFileSync(allowedUrl, "utf8"));
const productFiles = () => trackedFiles(/^server\/.*\.ts$/).filter((file) => !testFile.test(file) && !file.includes("/testing/"));

export function checkWholeChat(files = productFiles(), read = readSource, allowed = readAllowed()) {
  const out = [];
  for (const file of files) {
    const text = read(file);
    out.push(...unboundedPages(file, text));
    const finds = Object.groupBy(wholeChatFinds(file, text), ({ caller }) => caller);
    for (const caller of new Set([...Object.keys(finds), ...Object.keys(allowed[file] ?? {})])) {
      const hits = finds[caller] ?? [];
      const limit = allowed[file]?.[caller] ?? 0;
      if (hits.length > limit) for (const hit of hits) {
        out.push(`${hit.file}:${hit.line}: loads a whole chat to find one line (${caller} may hold ${limit}). By id: store.row(threadId, id). A card: store.optionRows(threadId).find(...). A routine run: store.routineRunRow. A handoff: store.mailRow. The newest that fits: store.findLast or store.findLastOnPath. Another key: give it to row_keys in server/message-db.ts`);
      }
      if (hits.length < limit) out.push(`${file}: whole-chat-finds.json allows ${caller} ${limit} but it has ${hits.length}; run node scripts/check-whole-chat.mjs --lower`);
    }
  }
  return out;
}

// Counts only go down: a new one is never written into the list.
function lower() {
  const allowed = readAllowed();
  const next = {};
  for (const file of productFiles()) {
    const finds = Object.groupBy(wholeChatFinds(file, readSource(file)), ({ caller }) => caller);
    const callers = Object.entries(allowed[file] ?? {}).flatMap(([caller, limit]) => (finds[caller] ? [[caller, Math.min(limit, finds[caller].length)]] : []));
    if (callers.length) next[file] = Object.fromEntries(callers);
  }
  writeFileSync(allowedUrl, `${JSON.stringify(next, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv.includes("--lower")) lower();
runCheck(import.meta.url, checkWholeChat);
