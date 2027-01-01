// The page kit: themed defaults for plain tags and a few classes, so a bot's page looks finished with little CSS of its own.
// Everything sits in one cascade layer, so any rule the page writes wins over it.
import { PAGE_THEME } from "../src/lib/page-theme.ts";

const INK = "#111318";
const channel = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luminance = (hex: string) => {
  const h = hex.length < 6 ? hex.slice(1, 4).replace(/./g, "$&$&") : hex.slice(1, 7);
  return 0.2126 * channel(parseInt(h.slice(0, 2), 16) / 255) + 0.7152 * channel(parseInt(h.slice(2, 4), 16) / 255) + 0.0722 * channel(parseInt(h.slice(4, 6), 16) / 255);
};
/** White or near-black, whichever has more contrast on a solid fill of this color. */
export const onFill = (hex: string) => (1.05 / (luminance(hex) + 0.05) >= (luminance(hex) + 0.05) / (luminance(INK) + 0.05) ? "#fff" : INK);
// Categorical hues stepped per scheme and checked for color-blind separation; c1-c8 in this order.
export const HUES = {
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"],
};
const hues = (list: string[]) => list.map((hex, i) => `--c${i + 1}:${hex};--on-c${i + 1}:${onFill(hex)}`).join(";");
export const STATUS = { dark: ["#7bd8a6", "#e7c56e", "#ff8c98"], light: ["#287a45", "#8a5a00", "#b42318"] };
const status = ([good, warn, bad]: string[]) => `--good:${good};--warn:${warn};--bad:${bad};--on-good:${onFill(good)};--on-warn:${onFill(warn)};--on-bad:${onFill(bad)}`;
const DARK = `${hues(HUES.dark)};--shadow:0 0 0 transparent`;
const LIGHT = `${hues(HUES.light)};--shadow:0 1px 2px rgb(16 24 40 / .05), 0 2px 8px -2px rgb(16 24 40 / .06)`;
const TONED = ".c1,.c2,.c3,.c4,.c5,.c6,.c7,.c8,.good,.warn,.bad";
// A fill holding text blocks is a solid panel and wraps; any other fill is a label that stays on one line.
const PANEL = ".fill:has(p, ul, ol, table, h1, h2, h3, h4)";
// Sibling spacing only under plain flow parents: a classed parent may be the bot's grid or flex row.
const FLOW = ":where(body, main, article, section:not([class]), div:not([class]))";
// Under the mouse a label that fits keeps its box and a cut-off one opens to its full text. Its parent never sizes it: 100% is a whole flex row or timeline.
const LABEL = ".fill:not(:has(p, ul, ol, table, h1, h2, h3, h4))";
// Badges in a line of text are left out: visible overflow gives an inline-block another baseline, and its line jumps.
const BOXED = `:is(div, li, td, th)${LABEL}`;

const KIT = `
:root { color-scheme: dark; --bg: #121316; --surface: #23252c; --line: #353944; --ink: #eeeff3; --muted: #a3a7b3; --accent: #929fff; --accent-ink: #121316; ${status(STATUS.dark)}; ${DARK}; --font: "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; --radius: 8px; }
@media (prefers-color-scheme: light) { :root { color-scheme: light; --bg: #f8f9fb; --surface: #ffffff; --line: #c7cbd4; --ink: #1b1d22; --muted: #606671; --accent: #0866d9; --accent-ink: #ffffff; ${status(STATUS.light)}; ${LIGHT}; } }
:root { --mono: ui-monospace, "Cascadia Code", "SF Mono", Consolas, monospace; --tone: var(--accent); --on-tone: var(--accent-ink); --card: color-mix(in srgb, var(--surface) 72%, var(--bg)); --soft: color-mix(in srgb, var(--ink) 5%, transparent); --hair: color-mix(in srgb, var(--line) 72%, transparent); }
*, ::before, ::after { box-sizing: border-box; }
html { background: radial-gradient(1000px 360px at 50% -220px, color-mix(in srgb, var(--accent) 11%, transparent), transparent) no-repeat, var(--bg); color: var(--ink); font: 15px/1.6 var(--font); -webkit-font-smoothing: antialiased; text-size-adjust: 100%; -webkit-text-size-adjust: 100%; scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--ink) 22%, transparent) transparent; }
h1, h2, h3, h4 { margin: 0; font-weight: 650; text-wrap: balance; }
h1 { font-size: clamp(1.6rem, 1.15rem + 1.5vw, 2.1rem); line-height: 1.15; letter-spacing: -.025em; margin-bottom: .4em; }
h2 { font-size: 1.2rem; line-height: 1.3; letter-spacing: -.012em; margin: 2em 0 .7em; }
h3 { font-size: 1rem; line-height: 1.35; margin: 1.4em 0 .45em; }
h4 { font-size: .9rem; margin: 1.2em 0 .4em; }
:is(h1, h2, h3, h4):first-child { margin-top: 0; }
h1 + p { color: var(--muted); font-size: 1.05rem; max-width: 64ch; }
p { margin: 0 0 .9em; text-wrap: pretty; }
p:last-child { margin-bottom: 0; }
a { color: var(--accent); text-decoration: none; text-underline-offset: 3px; }
a:hover { text-decoration: underline; }
b, strong { font-weight: 650; }
small { font-size: .85em; }
small, .muted, figcaption, dt { color: var(--muted); }
mark { background: color-mix(in srgb, var(--warn) 28%, transparent); color: inherit; border-radius: 3px; padding: 0 .2em; }
code, kbd, pre, samp { font-family: var(--mono); font-size: .88em; }
code { background: var(--soft); border: 1px solid var(--hair); border-radius: 5px; padding: .08em .35em; }
pre { background: var(--soft); border: 1px solid var(--hair); border-radius: var(--radius); padding: 14px 16px; overflow: auto; line-height: 1.55; }
pre code { background: none; border: 0; padding: 0; font-size: inherit; }
kbd { background: var(--card); border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 5px; padding: .05em .4em; }
hr { border: 0; height: 1px; background: var(--hair); margin: 2em 0; }
blockquote { margin: 1.2em 0; padding: .1em 0 .1em 1em; border-left: 3px solid var(--tone); color: var(--muted); }
ul, ol { margin: 0 0 1em; padding-left: 1.3em; }
:where(ul:not([class]), ol:not([class])) > li + li { margin-top: .3em; }
li::marker { color: var(--muted); }
:is(ul, ol):is(.grid, .row) { list-style: none; padding: 0; }
dl { display: grid; grid-template-columns: minmax(0, max-content) 1fr; gap: .45em 1.25em; margin: 0 0 1em; }
dd { margin: 0; }
img, svg, video, canvas { max-width: 100%; }
img, video { height: auto; border-radius: var(--radius); }
figure { margin: 1.5em 0; }
figcaption { font-size: .85em; margin-top: .5em; }
${FLOW} > section + section { margin-top: 2.25em; }
table { width: 100%; border-collapse: separate; border-spacing: 0; margin: 0 0 1.25em; font-size: .93rem; font-variant-numeric: tabular-nums; background: var(--card); border: 1px solid var(--hair); border-radius: calc(var(--radius) + 2px); box-shadow: var(--shadow); overflow: hidden; }
caption { caption-side: top; text-align: left; font-weight: 650; padding-bottom: .6em; }
th, td { padding: .65em .9em; text-align: left; vertical-align: top; border-bottom: 1px solid var(--hair); }
thead th { background: var(--soft); color: var(--muted); font-size: .72rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; vertical-align: bottom; }
tbody th { font-weight: 600; }
:is(tbody, tfoot):last-child > tr:last-child > * { border-bottom: 0; }
tbody tr { transition: background-color .12s; }
tbody tr:hover { background: var(--soft); }
:is(td, th):is(${TONED}):not(.fill) { background: color-mix(in srgb, var(--tone) 14%, transparent); }
details { background: var(--card); border: 1px solid var(--hair); border-radius: var(--radius); margin: 0 0 .6em; }
summary { display: flex; align-items: center; gap: .6em; padding: .7em 1em; font-weight: 600; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary::before { content: ""; flex: none; width: .42em; height: .42em; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(-45deg); transition: transform .15s; }
details[open] > summary::before { transform: rotate(45deg); }
details > :not(summary) { margin-inline: 1em; }
details > table { width: calc(100% - 2em); }
details > :is(img, svg, video, canvas) { max-width: calc(100% - 2em); }
details[open] > :last-child { margin-bottom: .9em; }
button { display: inline-flex; align-items: center; justify-content: center; gap: .5em; min-height: 36px; padding: 0 14px; font: inherit; font-weight: 550; color: var(--ink); background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); cursor: pointer; transition: background-color .15s, border-color .15s, transform .1s; }
button:hover { background: color-mix(in srgb, var(--ink) 8%, var(--card)); }
button:active { transform: translateY(1px); }
button:disabled { opacity: .45; cursor: not-allowed; transform: none; }
button.primary { color: var(--accent-ink); background: var(--accent); border-color: transparent; }
button.primary:hover { background: color-mix(in srgb, var(--accent) 86%, var(--ink)); }
button:is(${TONED}):not(.fill) { background: color-mix(in srgb, var(--tone) 15%, var(--card)); border-color: color-mix(in srgb, var(--tone) 45%, transparent); }
:is(input:not([type=checkbox], [type=radio], [type=range], [type=color], [type=file]), select, textarea) { min-height: 36px; padding: 6px 10px; font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: var(--radius); }
:is(input, select, textarea):focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
input, progress, meter { accent-color: var(--tone); }
progress, meter { width: 100%; height: 8px; border: 0; border-radius: 99px; overflow: hidden; vertical-align: middle; background: var(--soft); -webkit-appearance: none; appearance: none; }
progress::-webkit-progress-bar { background: var(--soft); }
progress::-webkit-progress-value { background: var(--tone); border-radius: 99px; }
progress::-moz-progress-bar { background: var(--tone); }
meter::-webkit-meter-bar { height: 8px; background: var(--soft); border: 0; border-radius: 99px; }
meter::-webkit-meter-optimum-value, meter::-webkit-meter-suboptimum-value, meter::-webkit-meter-even-less-good-value { background: var(--tone); border-radius: 99px; }
meter::-moz-meter-bar { background: var(--tone); }
::selection { background: color-mix(in srgb, var(--accent) 32%, transparent); }
.c1 { --tone: var(--c1); --on-tone: var(--on-c1); } .c2 { --tone: var(--c2); --on-tone: var(--on-c2); } .c3 { --tone: var(--c3); --on-tone: var(--on-c3); } .c4 { --tone: var(--c4); --on-tone: var(--on-c4); }
.c5 { --tone: var(--c5); --on-tone: var(--on-c5); } .c6 { --tone: var(--c6); --on-tone: var(--on-c6); } .c7 { --tone: var(--c7); --on-tone: var(--on-c7); } .c8 { --tone: var(--c8); --on-tone: var(--on-c8); }
.good { --tone: var(--good); --on-tone: var(--on-good); } .warn { --tone: var(--warn); --on-tone: var(--on-warn); } .bad { --tone: var(--bad); --on-tone: var(--on-bad); }
.card { background: var(--card); border: 1px solid var(--hair); border-radius: calc(var(--radius) + 4px); padding: 16px 18px; box-shadow: var(--shadow); }
.card > :first-child { margin-top: 0; }
.card > :last-child { margin-bottom: 0; }
.card:is(${TONED}):not(.fill) { background: color-mix(in srgb, var(--tone) 10%, var(--card)); border-color: color-mix(in srgb, var(--tone) 30%, transparent); border-left: 3px solid var(--tone); }
.grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--min, 220px)), 1fr)); }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
${FLOW} > :is(.card, .grid, .row):not(:last-child) { margin-bottom: 14px; }
.tag { display: inline-flex; align-items: center; gap: .45em; padding: .1em .65em; font-size: .8rem; font-weight: 550; line-height: 1.6; white-space: nowrap; color: var(--ink); background: color-mix(in srgb, var(--tone) 13%, transparent); border: 1px solid color-mix(in srgb, var(--tone) 26%, transparent); border-radius: 99px; }
.tag::before { content: ""; flex: none; width: .5em; height: .5em; border-radius: 50%; background: var(--tone); }
.tag.fill::before { width: 0; margin-right: -.45em; }
.fill { padding: 3px 8px; border-radius: min(var(--radius), 8px); background: var(--tone); color: var(--on-tone); font-size: .8125rem; font-weight: 550; line-height: 1.4; }
.fill :is(a, small, .muted) { color: inherit; }
.fill :is(small, .muted) { opacity: .8; }
.fill li::marker { color: inherit; }
${LABEL} { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
${LABEL} > * { overflow: hidden; text-overflow: ellipsis; }
${LABEL}:hover { position: relative; z-index: 2; min-width: max-content; box-shadow: 0 4px 14px rgb(0 0 0 / .22); }
${BOXED}:hover { overflow: visible; }
${PANEL} { padding: 14px 16px; border-radius: calc(var(--radius) + 4px); font-size: inherit; font-weight: inherit; line-height: inherit; }
@media (max-width: 600px) { .card { padding: 12px 14px; } }
@media (max-width: 560px) { table { display: block; overflow-x: auto; } }
`;

const KIT_FRAME = `
body { max-width: 1120px; margin: 0 auto; padding: clamp(20px, 5vw, 44px) clamp(18px, 5vw, 44px) 56px; }
@media (max-width: 600px) { body { padding-inline: 14px; } }
`;

const COLOR = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i;
const FONT = /^[\w\s",'-]{1,240}$/;
const RADIUS = /^\d{1,2}(\.\d{1,3})?(px|rem)$/;
const ROOT_TAG = /<(?:html|body)\b[^>]*>/gi;
const CLASS_ATTR = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
/** Ended the way a browser ends one, so no script hides in it. */
const COMMENT = /<!--(?:-?>|[^]*?--!?>)/y;
const DOCTYPE = /<!doctype[^>]*>/iy;
const asksForKit = (text: string) => [...text.matchAll(ROOT_TAG)].some(([tag]) => {
  const attr = CLASS_ATTR.exec(tag);
  return (attr?.[1] ?? attr?.[2] ?? attr?.[3] ?? "").toLowerCase().split(/\s+/).includes("wink");
});
/** Where the doctype ends after any BOM, whitespace and comments, else 0. A plain scan: nested regex repeats backtrack badly on a long run of comments. */
function doctypeEnd(text: string): number {
  let at = text.startsWith("\xEF\xBB\xBF") ? 3 : 0;
  for (;;) {
    while (at < text.length && /\s/.test(text[at]!)) at++;
    COMMENT.lastIndex = at;
    if (!COMMENT.test(text)) break;
    at = COMMENT.lastIndex;
  }
  DOCTYPE.lastIndex = at;
  return DOCTYPE.test(text) ? DOCTYPE.lastIndex : 0;
}

/** A bigger page is served as it is. */
export const PAGE_KIT_MAX = 4 * 1024 * 1024;

function theme(search: URLSearchParams): string {
  const vars: string[] = [];
  for (const name of Object.keys(PAGE_THEME)) {
    const value = search.get(name);
    if (!value || !COLOR.test(value)) continue;
    vars.push(`--${name}:${value}`);
    if (name === "good" || name === "warn" || name === "bad") vars.push(`--on-${name}:${onFill(value)}`);
  }
  const scheme = search.get("scheme");
  if (scheme === "light" || scheme === "dark") vars.push(`color-scheme:${scheme}`, scheme === "light" ? LIGHT : DARK);
  const font = search.get("font");
  const radius = search.get("radius");
  if (font && FONT.test(font)) vars.push(`--font:${font}`);
  if (radius && RADIUS.test(radius)) vars.push(`--radius:${radius}`);
  return vars.length ? `:root{${vars.join(";")}}` : "";
}

/** The page with the kit right after its doctype, or null when the page did not ask for it. */
export function withPageKit(page: Buffer, search: URLSearchParams, readStyle?: (href: string) => string | null): Buffer | null {
  const text = page.toString("latin1");
  if (!asksForKit(text)) return null;
  const frame = hasOwnFrame(text, readStyle) ? "" : KIT_FRAME;
  return insertAfterDoctype(page, text, `<style data-wink-kit>@layer wink {${KIT}${frame}${theme(search)}}</style>`);
}

function insertAfterDoctype(page: Buffer, text: string, html: string): Buffer {
  const at = doctypeEnd(text) || (text.startsWith("\xEF\xBB\xBF") ? 3 : 0);
  return Buffer.concat([page.subarray(0, at), Buffer.from(html), page.subarray(at)]);
}

export function afterDoctype(page: Buffer, html: string): Buffer {
  return insertAfterDoctype(page, page.toString("latin1"), html);
}

// 0 = unset, 1 = zero/full, 2 = non-zero/constrained
type Side = 0 | 1 | 2;
type Size = 0 | 1 | 2;
interface FrameBox {
  m: [Side, Side, Side, Side];
  p: [Side, Side, Side, Side];
  w: Size;
  mw: Size;
}
interface RootAttrs {
  htmlClasses: Set<string>;
  htmlId: string;
  bodyClasses: Set<string>;
  bodyId: string;
}

const ZERO = /^[+-]?(?:0+(?:\.0*)?|0*\.0+)(?:[a-z%]+)?$/i;
const FULL_WIDTH = /^(?:none|auto|initial|unset|revert(?:-layer)?|100(?:%|[dsl]?vw|vi))$/i;
const SCREEN_MEDIA = /^(?:all|screen)$/i;
const BODY_SEL = /^(?:(?::root|html)((?:[.#][\w-]+)*)\s*(?:>\s*)?)?body((?:[.#][\w-]+)*)$/i;
const SIMPLE_ATTR = /\s([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const HTML_SCAN = /<!--|<script(?=[\s/>])|<textarea(?=[\s/>])|<template(?=[\s/>])|<style(?=[\s/>])|<link(?=[\s/>])|<html(?=[\s/>])|<body(?=[\s/>])/gi;
const DATA_CSS_MAX = 512 * 1024;
const CSS_NEST_LIMIT = 16;

const emptyBox = (): FrameBox => ({ m: [0, 0, 0, 0], p: [0, 0, 0, 0], w: 0, mw: 0 });

function tagEnd(text: string, from: number): number {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

function readAttrs(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  SIMPLE_ATTR.lastIndex = 0;
  for (let m = SIMPLE_ATTR.exec(tag); m; m = SIMPLE_ATTR.exec(tag)) {
    const key = m[1]!.toLowerCase();
    if (!out.has(key)) out.set(key, m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

function decodeAttr(value: string): string {
  return value.includes("&")
    ? value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&apos;", "'").replaceAll("&amp;", "&")
    : value;
}

function closeTag(text: string, from: number, name: string) {
  const re = new RegExp(`</${name}(?=[\\s>])`, "gi");
  re.lastIndex = from;
  const match = re.exec(text);
  if (!match) return { contentEnd: text.length, next: text.length };
  const end = text.indexOf(">", match.index + match[0].length);
  return { contentEnd: match.index, next: end < 0 ? text.length : end + 1 };
}

function decodeDataCss(href: string, maxBytes: number): string | null {
  const comma = href.indexOf(",");
  if (comma < 0) return null;
  const meta = href.slice(5, comma).toLowerCase();
  if (!meta.startsWith("text/css")) return null;
  const payload = href.slice(comma + 1);
  if (meta.includes(";base64")) {
    if (payload.length * 0.75 > maxBytes) return null;
    return Buffer.from(payload, "base64").toString("latin1");
  }
  if (payload.length > maxBytes) return null;
  try {
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

function skipString(css: string, start: number, end: number): number {
  const quote = css[start]!;
  for (let i = start + 1; i < end;) {
    const q = css.indexOf(quote, i);
    if (q < 0 || q >= end) return end;
    let bs = 0;
    for (let k = q - 1; k >= start + 1 && css[k] === "\\"; k--) bs++;
    if (bs % 2 === 0) return q + 1;
    i = q + 1;
  }
  return end;
}

function skipComment(css: string, start: number, end: number): number {
  const close = css.indexOf("*/", start + 2);
  return close < 0 || close + 2 > end ? end : close + 2;
}

function skipBalancedBlock(css: string, openBrace: number, end: number): number {
  const re = /[{}'"\\]|\/\*/g;
  re.lastIndex = openBrace + 1;
  let depth = 1;
  for (let m = re.exec(css); m && m.index < end; m = re.exec(css)) {
    const tok = m[0];
    if (tok === "{") depth++;
    else if (tok === "}") {
      if (--depth === 0) return m.index + 1;
    } else if (tok === "/*") re.lastIndex = skipComment(css, m.index, end);
    else if (tok === "\\") re.lastIndex = m.index + 2;
    else re.lastIndex = skipString(css, m.index, end);
  }
  return end;
}

function stripCssComments(text: string): string {
  return text.includes("/*") ? text.replace(/\/\*[^]*?(?:\*\/|$)/g, " ") : text;
}

function splitTopLevel(text: string, delim: "," | " "): string[] {
  const out: string[] = [];
  let depth = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      i = skipString(text, i, text.length) - 1;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (depth === 0 && bracket === 0) {
      const hit = delim === " " ? /\s/.test(ch) : ch === ",";
      if (hit) {
        const part = text.slice(start, i).trim();
        if (part) out.push(part);
        start = i + 1;
      }
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function matchesQualifiers(qualifiers: string, classes: Set<string>, id: string): boolean {
  if (!qualifiers) return true;
  for (const part of qualifiers.match(/[.#][\w-]+/g) ?? []) {
    if (part[0] === "." ? !classes.has(part.slice(1)) : id !== part.slice(1)) return false;
  }
  return true;
}

function classifySelector(prelude: string, root: RootAttrs) {
  let univ = false;
  let body = false;
  const check = (raw: string, depth: number) => {
    const sel = raw.trim();
    if (!sel) return;
    if (sel === "*") {
      univ = true;
      return;
    }
    const wrap = /^:(?:is|where)\(([^]*)\)$/i.exec(sel);
    if (wrap && depth < 4) {
      for (const inner of splitTopLevel(wrap[1]!, ",")) check(inner, depth + 1);
      return;
    }
    const match = BODY_SEL.exec(sel);
    if (!match) return;
    if (matchesQualifiers(match[1] ?? "", root.htmlClasses, root.htmlId) && matchesQualifiers(match[2] ?? "", root.bodyClasses, root.bodyId)) {
      body = true;
    }
  };
  for (const part of splitTopLevel(stripCssComments(prelude), ",")) check(part, 0);
  return { univ, body };
}

function setFourSides(sides: [Side, Side, Side, Side], raw: string): void {
  const tokens = splitTopLevel(raw, " ");
  if (tokens.length < 1 || tokens.length > 4) return;
  const vals = tokens.map((tok): Side => (ZERO.test(tok) ? 1 : 2));
  const [a, b = a, c = a, d = b] = vals;
  sides[0] = a!;
  sides[1] = b!;
  sides[2] = c!;
  sides[3] = d!;
}

function setAxisSides(sides: [Side, Side, Side, Side], first: 0 | 3, second: 1 | 2, raw: string): void {
  const tokens = splitTopLevel(raw, " ");
  if (tokens.length < 1 || tokens.length > 2) return;
  const a: Side = ZERO.test(tokens[0]!) ? 1 : 2;
  const b: Side = tokens[1] ? (ZERO.test(tokens[1]) ? 1 : 2) : a;
  sides[first] = a;
  sides[second] = b;
}

function applyDecl(box: FrameBox, prop: string, rawVal: string, trackWidth: boolean): void {
  const val = stripCssComments(rawVal).replace(/\s*!\s*important\s*$/i, "").trim();
  if (!val) return;
  const one = (): Side => (ZERO.test(val) ? 1 : 2);
  switch (prop) {
    case "margin": return setFourSides(box.m, val);
    case "margin-top": case "margin-block-start": box.m[0] = one(); return;
    case "margin-right": case "margin-inline-end": box.m[1] = one(); return;
    case "margin-bottom": case "margin-block-end": box.m[2] = one(); return;
    case "margin-left": case "margin-inline-start": box.m[3] = one(); return;
    case "margin-block": return setAxisSides(box.m, 0, 2, val);
    case "margin-inline": return setAxisSides(box.m, 3, 1, val);
    case "padding": return setFourSides(box.p, val);
    case "padding-top": case "padding-block-start": box.p[0] = one(); return;
    case "padding-right": case "padding-inline-end": box.p[1] = one(); return;
    case "padding-bottom": case "padding-block-end": box.p[2] = one(); return;
    case "padding-left": case "padding-inline-start": box.p[3] = one(); return;
    case "padding-block": return setAxisSides(box.p, 0, 2, val);
    case "padding-inline": return setAxisSides(box.p, 3, 1, val);
    case "width": case "inline-size":
      if (trackWidth) box.w = FULL_WIDTH.test(val) ? 1 : 2;
      return;
    case "max-width": case "max-inline-size":
      if (trackWidth) box.mw = FULL_WIDTH.test(val) ? 1 : 2;
      return;
  }
}

const FRAME_PROPS = new Set([
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "margin-block", "margin-inline", "margin-block-start", "margin-block-end", "margin-inline-start", "margin-inline-end",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left", "padding-block", "padding-inline", "padding-block-start", "padding-block-end", "padding-inline-start", "padding-inline-end",
  "width", "max-width", "inline-size", "max-inline-size",
]);

function scanDeclarations(css: string, start: number, end: number, univ: FrameBox | null, body: FrameBox | null): number {
  const re = /[{};'"()[\]\\]|\/\*/g;
  let stmtStart = start;
  let paren = 0;
  let bracket = 0;
  re.lastIndex = start;

  const commit = (stmtEnd: number) => {
    let at = stmtStart;
    while (at < stmtEnd) {
      if (/\s/.test(css[at]!)) at++;
      else if (css[at] === "/" && css[at + 1] === "*") at = skipComment(css, at, stmtEnd);
      else break;
    }
    let colon = at;
    while (colon < stmtEnd) {
      if (css[colon] === ":") break;
      if (css[colon] === "/" && css[colon + 1] === "*") colon = skipComment(css, colon, stmtEnd);
      else colon++;
    }
    if (colon >= stmtEnd) return;
    const prop = stripCssComments(css.slice(at, colon)).trim().toLowerCase();
    if (!FRAME_PROPS.has(prop)) return;
    const rawVal = css.slice(colon + 1, stmtEnd);
    if (univ) applyDecl(univ, prop, rawVal, false);
    if (body) applyDecl(body, prop, rawVal, true);
  };

  for (let m = re.exec(css); m && m.index < end; m = re.exec(css)) {
    const tok = m[0];
    if (tok === "/*") re.lastIndex = skipComment(css, m.index, end);
    else if (tok === "\\") re.lastIndex = m.index + 2;
    else if (tok === '"' || tok === "'") re.lastIndex = skipString(css, m.index, end);
    else if (tok === "(") paren++;
    else if (tok === ")" && paren > 0) paren--;
    else if (tok === "[") bracket++;
    else if (tok === "]" && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0) {
      if (tok === "{") {
        // Skip nested CSS rules or nested @media inside body { ... }.
        const next = skipBalancedBlock(css, m.index, end);
        stmtStart = next;
        re.lastIndex = next;
      } else if (tok === ";") {
        commit(m.index);
        stmtStart = m.index + 1;
      } else if (tok === "}") {
        commit(m.index);
        return m.index + 1;
      }
    }
  }
  commit(end);
  return end;
}

function scanCss(css: string, start: number, end: number, root: RootAttrs, univ: FrameBox, body: FrameBox, depth = 0): number {
  const re = /[{};'"()[\]\\]|\/\*/g;
  let preludeStart = start;
  let paren = 0;
  let bracket = 0;
  re.lastIndex = start;

  for (let m = re.exec(css); m && m.index < end; m = re.exec(css)) {
    const tok = m[0];
    if (tok === "/*") re.lastIndex = skipComment(css, m.index, end);
    else if (tok === "\\") re.lastIndex = m.index + 2;
    else if (tok === '"' || tok === "'") re.lastIndex = skipString(css, m.index, end);
    else if (tok === "(") paren++;
    else if (tok === ")" && paren > 0) paren--;
    else if (tok === "[") bracket++;
    else if (tok === "]" && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0) {
      if (tok === ";") {
        preludeStart = m.index + 1;
      } else if (tok === "}") {
        if (depth > 0) return m.index + 1;
        preludeStart = m.index + 1;
      } else if (tok === "{") {
        const prelude = stripCssComments(css.slice(preludeStart, m.index)).trim();
        let next: number;
        if (prelude.startsWith("@")) {
          const at = /^@([a-z-]+)\b(.*)$/is.exec(prelude);
          const name = at?.[1]?.toLowerCase() ?? "";
          const rest = (at?.[2] ?? "").trim();
          const descend = depth < CSS_NEST_LIMIT && (
            (name === "layer" && rest.toLowerCase() !== "wink") ||
            (name === "media" && (!rest || SCREEN_MEDIA.test(rest)))
          );
          next = descend ? scanCss(css, m.index + 1, end, root, univ, body, depth + 1) : skipBalancedBlock(css, m.index, end);
        } else {
          const hit = classifySelector(prelude, root);
          next = hit.univ || hit.body
            ? scanDeclarations(css, m.index + 1, end, hit.univ ? univ : null, hit.body ? body : null)
            : skipBalancedBlock(css, m.index, end);
        }
        preludeStart = next;
        re.lastIndex = next;
      }
    }
  }
  return end;
}

/** True when the page zeroes body margin (or resets every element) without naming its own body width or padding. */
function hasOwnFrame(text: string, readStyle?: (href: string) => string | null): boolean {
  const root: RootAttrs = { htmlClasses: new Set(), htmlId: "", bodyClasses: new Set(), bodyId: "" };
  const sheets: Array<{ start: number; end: number } | { href: string }> = [];
  let bodyStyle = "";
  let dataLeft = DATA_CSS_MAX;

  HTML_SCAN.lastIndex = 0;
  for (let m = HTML_SCAN.exec(text); m; m = HTML_SCAN.exec(text)) {
    const token = m[0].toLowerCase();
    if (token === "<!--") {
      COMMENT.lastIndex = m.index;
      HTML_SCAN.lastIndex = COMMENT.test(text) ? COMMENT.lastIndex : text.length;
      continue;
    }
    const end = tagEnd(text, m.index + token.length);
    if (end < 0) break;
    if (token === "<script" || token === "<textarea" || token === "<template") {
      HTML_SCAN.lastIndex = closeTag(text, end + 1, token.slice(1)).next;
      continue;
    }
    const attrs = readAttrs(text.slice(m.index + token.length, end));
    if (token === "<html") {
      for (const cls of (attrs.get("class") ?? "").split(/\s+/)) if (cls) root.htmlClasses.add(cls);
      if (!root.htmlId) root.htmlId = attrs.get("id") ?? "";
      HTML_SCAN.lastIndex = end + 1;
    } else if (token === "<body") {
      for (const cls of (attrs.get("class") ?? "").split(/\s+/)) if (cls) root.bodyClasses.add(cls);
      if (!root.bodyId) root.bodyId = attrs.get("id") ?? "";
      const inline = attrs.get("style");
      if (inline) bodyStyle = bodyStyle ? `${bodyStyle};${decodeAttr(inline)}` : decodeAttr(inline);
      HTML_SCAN.lastIndex = end + 1;
    } else if (token === "<style") {
      const { contentEnd, next } = closeTag(text, end + 1, "style");
      const media = (attrs.get("media") ?? "").trim();
      if (!media || SCREEN_MEDIA.test(media)) sheets.push({ start: end + 1, end: contentEnd });
      HTML_SCAN.lastIndex = next;
    } else if (token === "<link") {
      const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
      const media = (attrs.get("media") ?? "").trim();
      const href = attrs.get("href");
      if (href && !attrs.has("disabled") && rel.includes("stylesheet") && !rel.includes("alternate") && (!media || SCREEN_MEDIA.test(media))) {
        sheets.push({ href: decodeAttr(href) });
      }
      HTML_SCAN.lastIndex = end + 1;
    }
  }

  if (!sheets.length && !bodyStyle) return false;
  const univ = emptyBox();
  const body = emptyBox();
  const inline = emptyBox();

  for (const sheet of sheets) {
    if ("start" in sheet) {
      scanCss(text, sheet.start, sheet.end, root, univ, body);
    } else if (sheet.href.slice(0, 5).toLowerCase() === "data:") {
      const css = decodeDataCss(sheet.href, dataLeft);
      if (css !== null) {
        dataLeft -= css.length;
        scanCss(css, 0, css.length, root, univ, body);
      }
    } else if (readStyle) {
      const css = readStyle(sheet.href);
      if (css) scanCss(css, 0, css.length, root, univ, body);
    }
  }
  if (bodyStyle) scanDeclarations(bodyStyle, 0, bodyStyle.length, null, inline);

  let marginZero = true;
  let hasSpace = false;
  for (let i = 0; i < 4; i++) {
    const mSide = inline.m[i] || body.m[i] || univ.m[i];
    const pSide = inline.p[i] || body.p[i] || univ.p[i];
    if (mSide !== 1) marginZero = false;
    if (pSide === 2) hasSpace = true;
  }
  const hasWidth = (inline.w || body.w) === 2 || (inline.mw || body.mw) === 2;
  return marginZero && !hasSpace && !hasWidth;
}
