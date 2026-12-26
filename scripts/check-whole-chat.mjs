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
    if (one) hits.push({ file, line: location(source, node.expression.name) });
  });
  return hits;
}

const readAllowed = () => JSON.parse(readFileSync(allowedUrl, "utf8"));
const productFiles = () => trackedFiles(/^server\/.*\.ts$/).filter((file) => !testFile.test(file) && !file.includes("/testing/"));

export function checkWholeChat(files = productFiles(), read = readSource, allowed = readAllowed()) {
  const out = [];
  for (const file of files) {
    const hits = wholeChatFinds(file, read(file));
    const limit = allowed[file] ?? 0;
    if (hits.length > limit) for (const hit of hits) {
      out.push(`${hit.file}:${hit.line}: loads a whole chat to find one line (this file may hold ${limit}). By id: store.row(threadId, id). A card: store.optionRows(threadId).find(...). A routine run: store.routineRunRow. A handoff: store.mailRow. The newest that fits: store.findLast or store.findLastOnPath. Another key: give it to row_keys in server/message-db.ts`);
    }
    if (hits.length < limit) out.push(`${file}: whole-chat-finds.json allows ${limit} but the file has ${hits.length}; run node scripts/check-whole-chat.mjs --lower`);
  }
  return out;
}

// Counts only go down: a new one is never written into the list.
function lower() {
  const allowed = readAllowed();
  const next = {};
  for (const file of productFiles()) {
    const count = Math.min(allowed[file] ?? 0, wholeChatFinds(file, readSource(file)).length);
    if (count) next[file] = count;
  }
  writeFileSync(allowedUrl, `${JSON.stringify(next, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv.includes("--lower")) lower();
runCheck(import.meta.url, checkWholeChat);
