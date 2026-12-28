import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { checkSavedFields } from "./check-saved-fields.mjs";
import { location, parseSource, readSource, runCheck, testFile, trackedFiles, walk } from "./repo-check.mjs";

// Each screen uses the shared parts in docs/ui-kit.md; a hand-rolled copy drifts from the rest of the app.
const allowedUrl = new URL("./ui-kit.json", import.meta.url);
const uiFile = /^(?:src\/.+\.(?:tsx?|css)|server\/steer-queue\.ts)$/;
const rules = ["text", "motion", "back", "menu", "button", "pill", "switch", "segmented", "select", "press", "focus", "row", "link", "keys", "dispatch", "engines", "has", "tabs", "follow", "saved-field", "list", "clipboard"];
// The sizes the app's words have, in px (docs/ui-kit.md#text-sizes).
const textSizes = [10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 15, 16, 17, 18, 20, 22, 24, 28];
const tokenFiles = new Set(["src/motion.css", "src/lib/motion.ts", "src/lib/motion-character.ts", "src/lib/phone-swipe.ts"]);
// Filters, tabs, chips and page actions keep the full round; a text button in any other file is on a card, notice or pop-up.
const pillPages = /^src\/components\/(?:BoardView|JumpToLatest|ModelIndexPhone|PluginsPanel|Reactions|Sidebar|SidebarConversations|TeamLibraryPanel)\.tsx$/;

const fix = {
  "saved-field": "use useSavedField from src/lib/saved-field.ts or capture the edit with saveField and apply the answer through .settle()",
  list: "add data-list-press={item.id} to the button so a moving row can only open the item pressed",
  text: `write one fixed size the app has (${textSizes.join(", ")}px): 14px or 13px for a name, 12.5px for a status, 12px for a second line, 10.5px for a chip. A narrow pane moves its words, it never resizes them (docs/ui-kit.md#text-sizes)`,
  motion: "use the --motion-* and --ease-* tokens or animate-* classes from src/motion.css, or MOTION_*_MS and EASE_* from src/lib/motion.ts (docs/ui-kit.md#motion)",
  back: "use <BackButton> from src/components/BackButton.tsx (docs/ui-kit.md#back)",
  menu: "use MENU_CLASS from src/components/MessageMenu.tsx for the panel and MENU_ITEM_HOVER from src/lib/menu-style.ts for its rows (docs/ui-kit.md#menus)",
  button: "use PRIMARY_BUTTON from src/lib/button-style.ts (docs/ui-kit.md#buttons)",
  pill: "take the corner from CARD_BUTTON in src/lib/button-style.ts, the theme's own up to 8px (docs/ui-kit.md#buttons)",
  switch: "use <DetailsSwitch> or <SwitchRow> from src/components/BotDetailsRows.tsx (docs/ui-kit.md#settings-row)",
  segmented: "use <Segmented> or <SegmentedRow> from src/components/Segmented.tsx (docs/ui-kit.md#settings-row)",
  select: 'use <AccountPicker field="combobox"> from src/components/UsageAccounts.tsx (docs/ui-kit.md#settings-row)',
  row: "a list row hovers with hover:bg-raised/50 (docs/ui-kit.md#hover-and-press)",
  link: 'add target="_blank" rel="noreferrer": a link without it replaces the Wink page, in the app window and in a browser tab',
  keys: "take the keys from shortcutKeys() or shortcutLabel() in src/lib/shortcuts.ts, which name them Option and Cmd on a Mac",
  press: "buttons get the shared press and hover fade from src/motion.css; drop the button's own transition-* (bare transition if it also moves) and active: classes, and make a clickable element a <button> (docs/ui-kit.md#hover-and-press)",
  focus: "use the shared keyboard outline, or focus-visible: for a keyboard-only style (docs/ui-kit.md#focus-ring)",
  dispatch: "use useStoreDispatch() from src/state/store.tsx; useStore() re-renders the component on every store change",
  engines: "read state.instances and ask through refreshInstances(), both from useStore() in src/state/store.tsx (lastEngineCheck() outside React): a screen with its own request runs a second full engine check and shows its rows late",
  has: "style the :has() element itself or give the styled child a class or attribute and name it (a custom property set on the :has() element can reach the rest); in Tailwind use has-[...]: on the element or in-[<ancestor>:has(...)]: instead of group-has- or peer-has-. A * or bare tag subject (div, svg) after :has() makes Chrome restyle every such element under it, the whole side pane, on every node added or removed",
  tabs: "use <TabScroll tab={...}> from src/components/TabScroll.tsx, which gives each tab its own scroll box; one box for every tab opens the next tab already scrolled down (docs/ui-kit.md#pages-and-panels)",
  follow: "use scrollToFollowBottom() from src/lib/bottom-follow.ts, which marks the move as the list's own and waits for a finger on it: a plain scroll closes an open message menu and drops a held one. A press on Jump to latest goes in jumpToLatest()",
  clipboard: "use useCopyText() from src/lib/clipboard.ts, which is true only once the clipboard took the text and tells the person when it did not (docs/ui-kit.md#buttons)",
};

const time = /(?<![\w.-])(\d*\.?\d+)(m?s)\b/g;
// Plain linear is a steady rate (timers, progress), not a curve; linear() is a curve.
const easing = /(?<![\w-])(?:ease(?:-in-out|-in|-out)?|linear(?=\()|step-start|step-end|cubic-bezier|steps)(?![\w-])/;

function stripVars(value) {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (!value.startsWith("var(", i)) {
      out += value[i];
      continue;
    }
    for (let depth = 0; i < value.length; i += 1) {
      if (value[i] === "(") depth += 1;
      else if (value[i] === ")" && !(depth -= 1)) break;
    }
    out += " ";
  }
  return out;
}

// Endless loops (spinners, shimmer) are ambient, and under a millisecond is the reduced-motion off switch.
export function rawMotion(value) {
  const plain = stripVars(value);
  if (/\binfinite\b/.test(plain)) return false;
  return easing.test(plain) || [...plain.matchAll(time)].some((match) => Number(match[1]) * (match[2] === "s" ? 1000 : 1) >= 1);
}

// What is wrong with a text size, or "" for one the app has. `set` holds the variables the file sets itself, checked where they are set.
export function oddText(value, set = new Set(), byPane = false) {
  const size = value.replace(/!\s*important/i, "").trim();
  if (/^(?:inherit|1em|100%|0(?:px)?)$/i.test(size)) return "";
  if (/\d(?:cq|[sld]?v)(?:w|h|i|b|min|max)\b/i.test(size)) return "follows the width of the pane or window";
  if (size.includes("(") && !(/^var\(--[\w-]+\)$/.test(size) && set.has(size.slice(4, -1)))) return "is worked out, not fixed";
  if (/^[\d.]+(?:em|rem|%)$/i.test(size)) return "follows the text around it";
  if (!size.includes("(") && !textSizes.includes(Number(/^([\d.]+)px$/i.exec(size)?.[1]))) return "is not one the app has";
  return byPane ? "changes with the width of the pane" : "";
}

// The size stands before the line height; font: inherit has none.
function fontSize(font) {
  const size = topLevel(font.trim(), (char) => /\s/.test(char)).find((part) => /^(?:[\d.]+(?:[a-z]|%)|(?:var|calc|min|max|clamp)\()/i.test(part));
  return size ? topLevel(size, (char) => char === "/")[0] : "inherit";
}

const namedSizes = { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, "2xl": 24, "3xl": 30, "4xl": 36, "5xl": 48, "6xl": 60, "7xl": 72, "8xl": 96, "9xl": 128 };

function oddTextClass(token) {
  const name = utility(token);
  if (/^\[zoom:(?!1\])/.test(name)) return "is scaled by zoom";
  const named = /^text-(xs|sm|base|lg|xl|[2-9]xl)(?:\/|$)/.exec(name);
  const own = /^(?:text-\[(?:length:(.+?)|((?:[\d.]|calc\(|min\(|max\(|clamp\().*?))\](?:\/.+)?|\[font-size:(.+)\]|text-\(length:(.+)\))$/.exec(name);
  const size = named ? `${namedSizes[named[1]]}px` : own?.slice(1).find(Boolean)?.replaceAll("_", " ");
  return size ? oddText(size, undefined, topLevel(token, (char) => char === ":").slice(0, -1).some((variant) => variant.startsWith("@"))) : "";
}

// Tailwind variants end at the last colon outside brackets.
function utility(token) {
  let depth = 0;
  let cut = 0;
  for (let i = 0; i < token.length; i += 1) {
    if ("[(".includes(token[i])) depth += 1;
    else if ("])".includes(token[i])) depth -= 1;
    else if (token[i] === ":" && !depth) cut = i + 1;
  }
  return token.slice(cut).replace(/^!|!$/g, "");
}

// group-has- and peer-has- compile to :has(...) *; an arbitrary variant is read as the selector it writes.
function wideHasClass(token) {
  const variants = topLevel(token, (char) => char === ":").slice(0, -1);
  return variants.some((variant) => /^(?:group|peer)-has-/.test(variant) || (variant.startsWith("[") && variant.includes(":has(") && wideHas(variant.slice(1, -1).replaceAll("_", " ").replaceAll("&", ".self"))));
}

function rawClass(token) {
  const name = utility(token);
  const arbitrary = (value) => value.startsWith("[") && rawMotion(value.slice(1, -1).replaceAll("_", " "));
  let match;
  if ((match = /^(?:duration|delay)-(.+)$/.exec(name))) return /^\d+$/.test(match[1]) ? Number(match[1]) > 0 : arbitrary(match[1]);
  if ((match = /^ease-(.+)$/.exec(name))) return /^(?:in|out|in-out)$/.test(match[1]) || arbitrary(match[1]);
  if ((match = /^animate-(\[.+\])$/.exec(name))) return arbitrary(match[1]);
  if ((match = /^\[(?:transition|animation)[a-z-]*:(.+)\]$/.exec(name))) return rawMotion(match[1].replaceAll("_", " "));
  return false;
}

// Splits at the characters where cut() holds outside (), [] and quotes.
function topLevel(text, cut) {
  const out = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if ("([".includes(char)) depth += 1;
    else if (")]".includes(char)) depth -= 1;
    else if (!depth && cut(char, text, i)) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

// The subject names no class, id or attribute: *, a bare tag or bare pseudo-classes match every such element below, and so do :is() lists that do.
function anyElement(compound) {
  const rest = compound.replace(/::?[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?/g, (pseudo) => {
    const inner = /^:(?:is|where)\((.*)\)$/s.exec(pseudo);
    return inner && topLevel(inner[1], (char) => char === ",").every((each) => !anyElement(subjectOf(each).subject)) ? " .x " : " ";
  });
  return !/[.#[]/.test(rest);
}

function subjectOf(selector) {
  const pieces = topLevel(selector.trim(), (char, text, i) => " >+~".includes(char) && !/[\\]/.test(text[i - 1] ?? ""));
  const subject = pieces.at(-1) ?? "";
  return { subject, before: selector.trim().slice(0, selector.trim().length - subject.length) };
}

// A * or bare tag subject after :has(), also inside the subject's :is() or :where(), as Tailwind's group-has- compiles to.
export function wideHas(selector) {
  const { subject, before } = subjectOf(selector);
  if (before.includes(":has(") && anyElement(subject)) return true;
  for (const match of subject.matchAll(/:(?:is|where|not)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g)) {
    if (topLevel(match[1], (char) => char === ",").some(wideHas)) return true;
  }
  return false;
}

function ringClass(token) {
  return /^(?:(?:inset-)?(?:ring|outline|shadow)(?:$|-(?!none$|0$))|\[(?:outline|box-shadow)[:-])/.test(utility(token));
}

function ringVariables(text) {
  const reads = new Map();
  const names = new Set();
  for (const [, prop, value] of text.matchAll(/(?<![\w-])(--[\w-]+|outline(?:-style|-width|-color)?|box-shadow)\s*:([^;{}]*)/gi)) {
    const vars = value.match(/--[\w-]+/g);
    if (!vars) continue;
    if (prop.startsWith("--")) reads.set(prop, [...(reads.get(prop) ?? []), ...vars]);
    else for (const name of vars) names.add(name);
  }
  // Set visits newly added names once, even when two variables refer to each other.
  for (const name of names) for (const ref of reads.get(name) ?? []) names.add(ref);
  return names;
}

function cssBlock(text, start) {
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && !--depth) return text.slice(start, i);
  }
  return text.slice(start);
}

function cssHits(file, text) {
  const plain = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const ringVars = ringVariables(plain);
  const hits = [];
  for (const match of plain.matchAll(/([^{};]+)\{/g)) {
    const prelude = match[1].trim();
    if (prelude.startsWith("@")) continue;
    let at = match.index + match[1].indexOf(prelude);
    if (/:focus/i.test(prelude)) {
      const body = cssBlock(plain, match.index + match[0].length);
      const direct = !body.includes("{") && topLevel(prelude, (char) => char === ",").every((part) => !/:focus/i.test(part) || /:focus-visible(?:::(?:before|after))?\s*$/i.test(part));
      const outline = /\boutline(?:-style|-width|-color)?\s*:\s*(?!\s|none\b|0(?:[a-z]+)?(?:\s|;|$))[^;]*/i.exec(body);
      const shadow = /\bbox-shadow\s*:\s*(?!\s|none\b)/i.test(body);
      const indirect = [...body.matchAll(/(--[\w-]+)\s*:/g)].some(([, name]) => ringVars.has(name));
      const applied = [...body.matchAll(/@apply\s+([^;{}]+)/g)].some(([, classes]) => classes.split(/\s+/).some(ringClass));
      if (shadow || indirect || applied || (outline && (!direct || /!\s*important/i.test(outline[0])))) hits.push({ rule: "focus", line: plain.slice(0, at).split("\n").length, what: "pointer focus ring", fix: fix.focus });
    }
    if (!prelude.includes(":has(")) continue;
    for (const selector of topLevel(prelude, (char) => char === ",")) {
      const start = at + selector.length - selector.trimStart().length;
      at += selector.length + 1;
      if (wideHas(selector)) hits.push({ rule: "has", line: plain.slice(0, start).split("\n").length, what: `:has() rule whose subject names no class or attribute: ${selector.trim().replace(/\s+/g, " ")}`, fix: fix.has });
    }
  }
  const panes = [...plain.matchAll(/@container\b[^{;]*\{/g)].map((match) => [match.index, match.index + match[0].length + cssBlock(plain, match.index + match[0].length).length]);
  const sizes = [...plain.matchAll(/(?<![\w-])(--[\w-]+|font|font-size|zoom)\s*:([^;{}]*)/g)].map((match) => ({ at: match.index, name: match[1], value: match[1] === "font" ? fontSize(match[2]) : match[2].trim() }));
  const set = new Set(sizes.map((size) => size.name));
  const read = new Set(["font", "font-size"]);
  for (const name of read) for (const size of sizes) if (size.name === name && /^var\(--[\w-]+\)$/.test(size.value)) read.add(size.value.slice(4, -1));
  for (const { at, name, value } of sizes) {
    const odd = name === "zoom" ? !/^(?:1|100%|normal)$/.test(value) && "is scaled by zoom" : read.has(name) && oddText(value, set, panes.some(([from, to]) => from < at && at < to));
    if (odd) hits.push({ rule: "text", line: plain.slice(0, at).split("\n").length, what: `text ${name === "zoom" ? "in an element with zoom: " : "size "}${value} ${odd}`, fix: fix.text });
  }
  for (const match of plain.matchAll(/(?<![\w-])(--[\w-]+|(?:transition|animation)(?:-duration|-delay|-timing-function)?)\s*:([^;{}]*)/g)) {
    if (!rawMotion(match[2])) continue;
    hits.push({ rule: "motion", line: plain.slice(0, match.index).split("\n").length, what: `raw ${match[1]} value`, fix: fix.motion });
  }
  return hits;
}

const nameOf = (name) => (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : "");
const textOf = (node) => (ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ") : undefined);
const motionProp = /^(?:transition|animation)(?:-?(?:duration|delay|timing-?function))?$/i;
const literal = (value) => (value && ts.isJsxExpression(value) ? value.expression : value);
// The value a style property gets: in an object, on el.style or through setProperty().
const styleSet = (node, prop) =>
  ts.isPropertyAssignment(node) && prop.test(nameOf(node.name)) ? node.initializer
    : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && nameOf(node.left.expression.name) === "style" && prop.test(node.left.name.text) ? node.right
      : ts.isCallExpression(node) && nameOf(node.expression.name) === "setProperty" && node.arguments[0] && prop.test(textOf(node.arguments[0]) ?? "") ? node.arguments[1]
        : undefined;
const words = (text) => new Set(text.split(/[\s"'\x60]+/));
// "Option A" is also a choice name, so Option with a space counts only when it ends the text.
const keyLabel = /(?<![\w-])(?:(?:Alt|Ctrl|Cmd)(?:[ +]Shift)?[ +]|Option(?:\+Shift)?\+)(?:[A-Z0-9\x60]|Enter)(?![\w-])|(?<![\w-])Option(?: Shift)? (?:[A-Z0-9\x60]|Enter)\s*$/;
// The whole list, with or without a query; /api/instances/<id>/... acts on one engine.
const engineList = /^\/api\/instances(?:\?|$)/;
// A filled-in key: `Alt+${key}`.
const filledKey = /(?<![\w-])(?:Alt|Ctrl|Cmd|Option)(?:\+Shift)?\+$/;
const keyText = (node) => keyLabel.test(textOf(node)) || (ts.isTemplateExpression(node) && [node.head, ...node.templateSpans.slice(0, -1).map((span) => span.literal)].some((part) => filledKey.test(part.text)));
const shortcutAttr = (node) => {
  let up = node.parent;
  while (up && !ts.isJsxAttribute(up) && !ts.isPropertyAssignment(up)) up = up.parent;
  return Boolean(up) && nameOf(up.name) === "aria-keyshortcuts";
};

// The className as text: literals, same-file consts spelled out, and identifiers kept so MENU_CLASS-style names show.
function classText(node, consts, seen = new Set()) {
  if (!node) return "";
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) return node.text;
  if (ts.isIdentifier(node)) {
    const value = consts.get(node.text);
    if (!value || seen.has(node.text)) return node.text;
    seen.add(node.text);
    return `${node.text} ${classText(value, consts, seen)}`;
  }
  let text = "";
  ts.forEachChild(node, (child) => {
    text += ` ${classText(child, consts, seen)}`;
  });
  return text;
}

function rawTiming(object) {
  let raw = false;
  for (const prop of object.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = nameOf(prop.name);
    const value = prop.initializer;
    if (name === "iterations" && /\bInfinity\b/.test(value.getText())) return false;
    if ((name === "duration" || name === "delay") && ts.isNumericLiteral(value) && Number(value.text) > 0) raw = true;
    if (name === "easing" && textOf(value) !== undefined && rawMotion(textOf(value))) raw = true;
  }
  return raw;
}

// The tabs a box shows by turns: {tab === "a" && ...}{tab === "b" && ...} straight inside it.
function turns(element) {
  const seen = new Map();
  for (const child of element.children) {
    let test = ts.isJsxExpression(child) ? child.expression : undefined;
    if (test && ts.isConditionalExpression(test)) test = test.condition;
    while (test && ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) test = test.left;
    if (!test || !ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken || !ts.isStringLiteralLike(test.right)) continue;
    const name = test.left.getText();
    seen.set(name, (seen.get(name) ?? new Set()).add(test.right.text));
  }
  return [...seen.values()].some((values) => values.size > 1);
}

const fullRound = (classes) => [...classes].some((name) => utility(name) === "rounded-full");
// Round icon buttons, counts and avatars have no side padding this wide.
const sidePadding = (classes) => [...classes].some((name) => /^p[xlr]-(?:[2-9]|\d\d|\[\d\dpx)/.test(utility(name)));
const exportedButton = (node) => ts.isVariableDeclaration(node) && /(?<!ICON)_BUTTON$/.test(nameOf(node.name)) && Boolean(node.parent.parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));

const useStoreCall = (node) => node && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useStore";
const dispatchOnly = (node) =>
  (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.name.elements.length === 1 && nameOf(node.name.elements[0].propertyName ?? node.name.elements[0].name) === "dispatch" && useStoreCall(node.initializer))
  || (ts.isPropertyAccessExpression(node) && node.name.text === "dispatch" && useStoreCall(node.expression));

const handScroll = (node) => {
  const moves = (ts.isBinaryExpression(node) && /^[+-]?=$/.test(node.operatorToken.getText()) && nameOf(node.left.name) === "scrollTop")
    || (ts.isCallExpression(node) && /^scroll(?:To|By|IntoView)?$/.test(nameOf(node.expression.name)));
  let up = moves && node.parent;
  while (up && !(ts.isVariableDeclaration(up) && nameOf(up.name) === "jumpToLatest")) up = up.parent;
  return moves && !up;
};

function tsHits(file, text) {
  const source = parseSource(file, text);
  const icons = new Map();
  const consts = new Map();
  const styles = new Set();
  let chatList = false;
  walk(source, (node) => {
    if (ts.isJsxAttribute(node) && nameOf(node.name) === "data-orbit-transcript") chatList = true;
    if (ts.isJsxAttribute(node) && nameOf(node.name) === "style") styles.add(literal(node.initializer)?.getText());
    if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === "lucide-react" && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const item of node.importClause.namedBindings.elements) icons.set(item.name.text, (item.propertyName ?? item.name).text.replace(/^Lucide/, "").replace(/Icon$/, ""));
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) consts.set(node.name.text, node.initializer);
  });
  const iconOf = (node) => {
    const tag = ts.isJsxSelfClosingElement(node) ? node.tagName : ts.isJsxElement(node) ? node.openingElement.tagName : undefined;
    return tag && ts.isIdentifier(tag) ? icons.get(tag.text) : undefined;
  };
  const hasIcon = (node, names) => {
    let found = false;
    walk(node, (child) => {
      if (names.includes(iconOf(child))) found = true;
    });
    return found;
  };
  const motion = !tokenFiles.has(file);
  const keys = file.startsWith("src/components/");
  const hits = [];
  const done = new Set();
  const looked = new Set();
  const hit = (rule, node, what) => hits.push({ rule, line: location(source, node), what, fix: fix[rule] });
  checkSavedFields(source, (node, reason = "a late answer can replace typed text") => hit("saved-field", node, reason));
  const claim = (node) => walk(node, (child) => done.add(child));
  walk(source, (node) => {
    if (done.has(node)) return;
    const size = styleSet(node, /^font-?size$/i) ?? (ts.isJsxAttribute(node) && nameOf(node.name) === "fontSize" ? literal(node.initializer) : undefined);
    const oddSize = size && oddText(ts.isNumericLiteral(size) ? `${size.text}px` : ts.isStringLiteralLike(size) ? size.text : "calc()");
    if (oddSize) hit("text", node, `text size ${size.getText()} ${oddSize}`);
    const zoom = styleSet(node, /^zoom$/);
    const inStyle = !ts.isPropertyAssignment(node) || styles.has(node.parent.getText()) || styles.has(nameOf(ts.findAncestor(node, ts.isVariableDeclaration)?.name));
    if (zoom && inStyle && zoom.getText() !== "1") hit("text", node, `text in an element with zoom: ${zoom.getText()} is scaled by zoom`);
    if (dispatchOnly(node)) hit("dispatch", node, "useStore() read only for dispatch");
    if (file !== "src/lib/clipboard.ts" && ts.isCallExpression(node) && /\bclipboard\??\.write(?:Text)?$/.test(node.expression.getText().replace(/\s/g, ""))) hit("clipboard", node, "a clipboard write by hand");
    // A hook or helper can hold the chat list too, so a move to the end counts in every file.
    if (file !== "src/lib/bottom-follow.ts" && handScroll(node) && (chatList || /\bscrollHeight\b/.test(node.getText()))) hit("follow", node, chatList ? "a chat list scrolled by hand" : "a box moved to its end by hand");
    if (exportedButton(node) && !pillPages.test(file) && fullRound(words(classText(node.initializer, consts)))) hit("pill", node, `full-round ${nameOf(node.name)}`);
    if (motion && ts.isObjectLiteralExpression(node) && (node.properties.some((prop) => nameOf(prop.name) === "easing") || (ts.isCallExpression(node.parent) && node.parent.arguments[1] === node && nameOf(node.parent.expression.name) === "animate"))) {
      if (rawTiming(node)) {
        hit("motion", node, "raw animation timing");
        claim(node);
      }
      return;
    }
    if (motion && ts.isCallExpression(node) && nameOf(node.expression.name) === "animate" && node.arguments[1] && ts.isNumericLiteral(node.arguments[1]) && Number(node.arguments[1].text) > 0) {
      hit("motion", node, "raw animation duration");
      return;
    }
    const styleValue = styleSet(node, motionProp);
    if (motion && styleValue && textOf(styleValue) !== undefined) {
      if (rawMotion(textOf(styleValue))) {
        hit("motion", styleValue, "raw transition or animation value");
        claim(styleValue);
      }
      return;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      if (file !== "src/state/store.tsx" && engineList.test(ts.isTemplateExpression(node) ? node.head.text : node.text)) hit("engines", node, "engine list requested outside the store");
      const tokens = words(textOf(node));
      if ([...tokens].some((token) => /(?:\bfocus(?:-within)?(?:\/\w+)?:|\[[^\]]*:focus\b)/.test(token) && ringClass(token))) hit("focus", node, "pointer focus ring");
      const wide = [...tokens].find(wideHasClass);
      if (wide) hit("has", node, `class ${wide} restyles every element under its :has()`);
      for (const token of tokens) {
        const odd = oddTextClass(token);
        if (odd) hit("text", node, `text size ${token} ${odd}`);
      }
      if (motion && [...tokens].some(rawClass)) hit("motion", node, "raw duration, delay or easing class");
      if (keys && !shortcutAttr(node) && keyText(node)) hit("keys", node, "hand-written shortcut keys");
      if ([...tokens].some((name) => /(?:^|[:-])active:\S/.test(name))) hit("press", node, "hand-rolled press state");
      if (!looked.has(node) && ["bg-card", "rounded-xl", "shadow-2xl", "shadow-black/60"].every((name) => tokens.has(name)) && !(ts.isVariableDeclaration(node.parent) && nameOf(node.parent.name) === "MENU_CLASS")) {
        hit("menu", node, "hand-rolled menu look");
      }
      return;
    }
    if (keys && ts.isJsxText(node) && keyLabel.test(node.text.replace(/\s+/g, " "))) hit("keys", node, "hand-written shortcut keys");
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const attr = (name) => node.attributes.properties.find((prop) => ts.isJsxAttribute(prop) && nameOf(prop.name) === name)?.initializer;
    const roleValue = literal(attr("role"));
    const role = roleValue && ts.isStringLiteralLike(roleValue) ? roleValue.text : "";
    const className = literal(attr("className"));
    const cls = classText(className, consts);
    const classes = words(cls);
    if (role === "switch" && file !== "src/components/BotDetailsRows.tsx") hit("switch", node, "hand-rolled switch");
    if ((role === "radiogroup" || role === "tablist") && file !== "src/components/Segmented.tsx" && [/^bg-(?:inset|raised)(?:\/\d+)?$/, /^p-(?:1|0\.5|\[[23]px\])$/, /^rounded-(?:lg|xl|2xl|full)$/].every((look) => [...classes].some((name) => look.test(name)))) {
      hit("segmented", node, "hand-rolled segmented control");
    }
    if ((role === "menu" || (role === "listbox" && (classes.has("absolute") || classes.has("fixed")))) && !/\bMENU_CLASS\b/.test(cls)) {
      hit("menu", node, `hand-rolled ${role} panel`);
      if (className) walk(className, (child) => looked.add(child));
    }
    if (/^menuitem(?:radio|checkbox)?$/.test(role) && !/\bMENU_ITEM_HOVER\b/.test(cls)) hit("menu", node, "hand-rolled menu row");
    const rowHover = classes.has("w-full") && classes.has("text-left") && [...classes].find((name) => /^hover:bg-raised\/\d+$/.test(name) && name !== "hover:bg-raised/50");
    if (rowHover) hit("row", node, `list row hover ${rowHover}`);
    const tag = nameOf(node.tagName);
    if (attr("onClick") && role !== "radio" && !attr("aria-pressed") && !attr("data-list-press") && /\.(?:id|key|messageId)$/.test(literal(attr("key"))?.getText() ?? "") &&
        ts.findAncestor(node, (parent) => ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === "map")) {
      hit("list", node, "list button without a press identity");
    }
    if (tag === "select") hit("select", node, "browser-made list");
    if (/^(?:div|span|li|img|p|td|tr|section|article)$/.test(tag) && attr("onClick") && role !== "separator" && role !== "button" && [...classes].some((name) => /(?:^|:)hover:/.test(name))) hit("press", node, `clickable <${tag}> with a hover`);
    if ((tag === "button" || role === "button") && [...classes].some((name) => !name.startsWith("motion-reduce:") && /^transition-(?:colors|opacity|shadow|transform|none|\[.+\])$/.test(utility(name)))) hit("press", node, "own transition class on a button");
    const target = literal(attr("target"));
    if (tag === "a" && attr("href") && !(target && ts.isStringLiteralLike(target) && target.text === "_blank")) hit("link", node, "link that opens in place");
    if ([...classes].some((name) => /^overflow-(?:y-)?(?:auto|scroll)$/.test(utility(name))) && !attr("key") && ts.isJsxOpeningElement(node) && turns(node.parent)) hit("tabs", node, "one scroll box for every tab");
    if ((tag === "button" || tag === "a" || role === "button") && !pillPages.test(file) && fullRound(classes) && sidePadding(classes)) hit("pill", node, "full-round text button");
    if (tag !== "button") return;
    const element = ts.isJsxOpeningElement(node) ? node.parent : undefined;
    const label = ["aria-label", "title", "onClick"].map((name) => attr(name)?.getText() ?? "").join(" ");
    if (classes.has("bg-accent") && classes.has("text-accent-ink") && !/\bPRIMARY_BUTTON\b/.test(cls)) hit("button", node, "hand-rolled primary button");
    if (!element) return;
    const arrow = element.children.some((child) => ts.isJsxText(child) && /^\s*[‹←]/.test(child.text));
    const pager = /prev|next|older|newer|earlier|later|scroll|collapse/i.test(label) || (ts.isJsxElement(element.parent) && hasIcon(element.parent, ["ChevronRight", "ArrowRight"]));
    if ((arrow || hasIcon(element, ["ChevronLeft", "ArrowLeft"])) && !pager && file !== "src/components/BackButton.tsx") hit("back", node, "hand-rolled back button");
  });
  return hits;
}

export function uiKitHits(file, text) {
  if (file.endsWith(".css")) return tokenFiles.has(file) ? [] : cssHits(file, text);
  return tsHits(file, text);
}

// A text size that stays says why, beside how many there are.
const limitOf = (entry) => entry?.hits ?? entry ?? 0;
const readAllowed = () => JSON.parse(readFileSync(allowedUrl, "utf8"));
const uiFiles = () => trackedFiles(uiFile).filter((file) => !testFile.test(file));

function scan(files, read) {
  const found = {};
  for (const file of files) for (const hit of uiKitHits(file, read(file))) ((found[hit.rule] ??= {})[file] ??= []).push(hit);
  return found;
}

export function checkUiKit(files = uiFiles(), read = readSource, allowed = readAllowed()) {
  const found = scan(files, read);
  const out = [];
  for (const [rule, byFile] of Object.entries(found)) {
    for (const [file, hits] of Object.entries(byFile)) {
      const limit = limitOf(allowed[rule]?.[file]);
      if (hits.length <= limit) continue;
      const note = limit ? ` (one of ${hits.length}; ui-kit.json allows ${limit})` : "";
      for (const hit of hits) out.push(`${file}:${hit.line}: ${hit.what}${note}; ${hit.fix}`);
    }
  }
  for (const [rule, byFile] of Object.entries(allowed)) {
    for (const [file, entry] of Object.entries(byFile)) {
      const limit = limitOf(entry);
      const count = found[rule]?.[file]?.length ?? 0;
      if (rule === "text" && !entry.why) out.push(`${file}: ui-kit.json gives no reason for its own text size; add "why"`);
      if (count < limit) out.push(`${file}: ui-kit.json allows ${limit} ${rule} hits but the file has ${count}; run node scripts/check-ui-kit.mjs --lower`);
    }
  }
  return out;
}

// Counts only go down: a new hand-rolled part is never written into the list.
function lower() {
  const allowed = readAllowed();
  const found = scan(uiFiles(), readSource);
  const next = {};
  for (const rule of rules) {
    for (const [file, entry] of Object.entries(allowed[rule] ?? {})) {
      const count = Math.min(limitOf(entry), found[rule]?.[file]?.length ?? 0);
      if (count) (next[rule] ??= {})[file] = entry.why ? { ...entry, hits: count } : count;
    }
  }
  writeFileSync(allowedUrl, `${JSON.stringify(next, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv.includes("--lower")) lower();
runCheck(import.meta.url, checkUiKit);
