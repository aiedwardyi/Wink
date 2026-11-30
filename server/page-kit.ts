// The page kit: themed defaults for plain tags and a few classes, so a bot's page looks finished with little CSS of its own.
// Everything sits in one cascade layer, so any rule the page writes wins over it.
import { PAGE_THEME } from "../src/lib/page-theme.ts";

// Categorical hues stepped per scheme and checked for color-blind separation; c1-c8 in this order.
const DARK = "--c1:#338ced;--c2:#e76624;--c3:#00a888;--c4:#d28e05;--c5:#e24d8b;--c6:#0aac23;--c7:#9887ef;--c8:#eb6263;--shadow:0 0 0 transparent";
const LIGHT = "--c1:#257de0;--c2:#f47230;--c3:#00b894;--c4:#f2a600;--c5:#ee7fac;--c6:#008a17;--c7:#6a4ce2;--c8:#ec4647;--shadow:0 1px 2px rgb(16 24 40 / .05), 0 2px 8px -2px rgb(16 24 40 / .06)";
const TONED = ".c1,.c2,.c3,.c4,.c5,.c6,.c7,.c8,.good,.warn,.bad";

const KIT = `
:root { color-scheme: dark; --bg: #121316; --surface: #23252c; --line: #353944; --ink: #eeeff3; --muted: #a3a7b3; --accent: #929fff; --accent-ink: #121316; --good: #7bd8a6; --warn: #e7c56e; --bad: #ff8c98; ${DARK}; --font: "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; --radius: 8px; }
@media (prefers-color-scheme: light) { :root { color-scheme: light; --bg: #f8f9fb; --surface: #ffffff; --line: #c7cbd4; --ink: #1b1d22; --muted: #606671; --accent: #0866d9; --accent-ink: #ffffff; --good: #287a45; --warn: #8a5a00; --bad: #b42318; ${LIGHT}; } }
:root { --mono: ui-monospace, "Cascadia Code", "SF Mono", Consolas, monospace; --tone: var(--accent); --card: color-mix(in srgb, var(--surface) 72%, var(--bg)); --soft: color-mix(in srgb, var(--ink) 5%, transparent); --hair: color-mix(in srgb, var(--line) 72%, transparent); }
*, ::before, ::after { box-sizing: border-box; }
html { background: radial-gradient(1000px 360px at 50% -220px, color-mix(in srgb, var(--accent) 11%, transparent), transparent) no-repeat, var(--bg); color: var(--ink); font: 15px/1.6 var(--font); -webkit-font-smoothing: antialiased; text-size-adjust: 100%; -webkit-text-size-adjust: 100%; scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--ink) 22%, transparent) transparent; }
body { max-width: 1120px; margin: 0 auto; padding: clamp(20px, 5vw, 44px) clamp(18px, 5vw, 44px) 56px; }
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
li + li { margin-top: .3em; }
li::marker { color: var(--muted); }
:is(ul, ol):is(.grid, .row) { list-style: none; padding: 0; }
:is(.grid, .row) > li + li { margin-top: 0; }
dl { display: grid; grid-template-columns: minmax(0, max-content) 1fr; gap: .45em 1.25em; margin: 0 0 1em; }
dd { margin: 0; }
img, svg, video, canvas { max-width: 100%; }
img, video { height: auto; border-radius: var(--radius); }
figure { margin: 1.5em 0; }
figcaption { font-size: .85em; margin-top: .5em; }
section + section { margin-top: 2.25em; }
table { width: 100%; border-collapse: separate; border-spacing: 0; margin: 0 0 1.25em; font-size: .93rem; font-variant-numeric: tabular-nums; background: var(--card); border: 1px solid var(--hair); border-radius: calc(var(--radius) + 2px); box-shadow: var(--shadow); overflow: hidden; }
caption { caption-side: top; text-align: left; font-weight: 650; padding-bottom: .6em; }
th, td { padding: .65em .9em; text-align: left; vertical-align: top; border-bottom: 1px solid var(--hair); }
thead th { background: var(--soft); color: var(--muted); font-size: .72rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; vertical-align: bottom; }
tbody th { font-weight: 600; }
:is(tbody, tfoot):last-child > tr:last-child > * { border-bottom: 0; }
tbody tr { transition: background-color .12s; }
tbody tr:hover { background: var(--soft); }
:is(td, th):is(${TONED}) { background: color-mix(in srgb, var(--tone) 14%, transparent); }
details { background: var(--card); border: 1px solid var(--hair); border-radius: var(--radius); margin: 0 0 .6em; }
summary { display: flex; align-items: center; gap: .6em; padding: .7em 1em; font-weight: 600; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary::before { content: ""; flex: none; width: .42em; height: .42em; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(-45deg); transition: transform .15s; }
details[open] > summary::before { transform: rotate(45deg); }
details > :not(summary) { margin-inline: 1em; }
details[open] > :last-child { margin-bottom: .9em; }
button { display: inline-flex; align-items: center; justify-content: center; gap: .5em; min-height: 36px; padding: 0 14px; font: inherit; font-weight: 550; color: var(--ink); background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); cursor: pointer; transition: background-color .15s, border-color .15s, transform .1s; }
button:hover { background: color-mix(in srgb, var(--ink) 8%, var(--card)); }
button:active { transform: translateY(1px); }
button:disabled { opacity: .45; cursor: not-allowed; transform: none; }
button.primary { color: var(--accent-ink); background: var(--accent); border-color: transparent; }
button.primary:hover { background: color-mix(in srgb, var(--accent) 86%, var(--ink)); }
button:is(${TONED}) { background: color-mix(in srgb, var(--tone) 15%, var(--card)); border-color: color-mix(in srgb, var(--tone) 45%, transparent); }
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
.c1 { --tone: var(--c1); } .c2 { --tone: var(--c2); } .c3 { --tone: var(--c3); } .c4 { --tone: var(--c4); } .c5 { --tone: var(--c5); } .c6 { --tone: var(--c6); } .c7 { --tone: var(--c7); } .c8 { --tone: var(--c8); }
.good { --tone: var(--good); } .warn { --tone: var(--warn); } .bad { --tone: var(--bad); }
.card { background: var(--card); border: 1px solid var(--hair); border-radius: calc(var(--radius) + 4px); padding: 16px 18px; box-shadow: var(--shadow); }
.card > :first-child { margin-top: 0; }
.card > :last-child { margin-bottom: 0; }
.card:is(${TONED}) { background: color-mix(in srgb, var(--tone) 10%, var(--card)); border-color: color-mix(in srgb, var(--tone) 30%, transparent); border-left: 3px solid var(--tone); }
.grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--min, 220px)), 1fr)); }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
:where(body, main, article, section:not([class]), div:not([class])) > :is(.card, .grid, .row):not(:last-child) { margin-bottom: 14px; }
.tag { display: inline-flex; align-items: center; gap: .45em; padding: .1em .65em; font-size: .8rem; font-weight: 550; line-height: 1.6; white-space: nowrap; color: var(--ink); background: color-mix(in srgb, var(--tone) 13%, transparent); border: 1px solid color-mix(in srgb, var(--tone) 26%, transparent); border-radius: 99px; }
.tag::before { content: ""; flex: none; width: .5em; height: .5em; border-radius: 50%; background: var(--tone); }
@media (max-width: 560px) { table { display: block; overflow-x: auto; } }
`;

const COLOR = /^#[\da-f]{3,8}$/i;
const FONT = /^[\w\s",'-]{1,240}$/;
const RADIUS = /^\d{1,2}(\.\d{1,3})?(px|rem)$/;
const OPT_IN = /<(?:html|body)\b[^>]*?\sclass\s*=\s*(?:"[^"]*\bwink\b|'[^']*\bwink\b|wink\b)/i;
const DOCTYPE = /^(?:\xEF\xBB\xBF)?\s*<!doctype[^>]*>/i;
/** A bigger page is served as it is. */
export const PAGE_KIT_MAX = 4 * 1024 * 1024;

function theme(search: URLSearchParams): string {
  const vars: string[] = [];
  for (const name of Object.keys(PAGE_THEME)) {
    const value = search.get(name);
    if (value && COLOR.test(value)) vars.push(`--${name}:${value}`);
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
export function withPageKit(page: Buffer, search: URLSearchParams): Buffer | null {
  const text = page.toString("latin1");
  if (!OPT_IN.test(text)) return null;
  const at = DOCTYPE.exec(text)?.[0].length ?? (text.startsWith("\xEF\xBB\xBF") ? 3 : 0);
  return Buffer.concat([page.subarray(0, at), Buffer.from(`<style data-wink-kit>@layer wink {${KIT}${theme(search)}}</style>`), page.subarray(at)]);
}
