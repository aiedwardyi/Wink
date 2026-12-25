// Reads the skin blocks out of src/styles.css and measures every text/surface
// pair the components actually produce. Run it after touching a palette:
//
//   node scripts/check-skin-contrast.mjs
//
// It parses the CSS rather than taking a second copy of the values, so the
// check can never pass against a palette that is no longer the shipped one.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = ["src/styles.css", "src/skins/fresh-dark.css"].map((file) => readFileSync(join(root, file), "utf8")).join("\n");
const sceneCss = readFileSync(join(root, "src/scenes/scenes.css"), "utf8");

function declarations(body) {
  const tokens = {};
  for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[name] = value.trim();
  }
  return tokens;
}

/** The tokens every skin starts from: the `@theme` defaults plus the bare
 * `:root` block. A skin that does not redefine one of these still SHIPS it,
 * so the check has to measure it — otherwise a token upstream adds is
 * inherited untested by every skin, and the run stays green while a light
 * skin wears a dark skin's focus ring. That is exactly what happened when
 * upstream introduced --color-focus. */
function parseBase(source) {
  const base = {};
  for (const [, body] of source.matchAll(/(?:@theme|:root)\s*\{([^}]*)\}/g)) {
    Object.assign(base, declarations(body));
  }
  return base;
}

/** Every `[data-skin="x"] { … }` block, as id → {token: value}, over the
 * inherited base so a skin is measured as it actually renders. */
function parseSkins(source) {
  const base = parseBase(source);
  const skins = new Map();
  for (const [, selectors, body] of source.matchAll(/((?:\[data-skin="[a-z-]+"\]\s*,\s*)*\[data-skin="[a-z-]+"\])\s*\{([^}]*)\}/g)) {
    for (const [, id] of selectors.matchAll(/\[data-skin="([a-z-]+)"\]/g)) skins.set(id, { ...base, ...declarations(body) });
  }
  return skins;
}

function parseHex(hex) {
  const h = hex.replace("#", "").trim();
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
    a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
  };
}

/** Foreground alpha composited over an opaque background. */
function flatten(fg, bg) {
  if (fg.a === 1) return fg;
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  };
}

function luminance({ r, g, b }) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(fgHex, bgHex) {
  const bg = parseHex(bgHex);
  const fg = flatten(parseHex(fgHex), bg);
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

// The side pane toggle's count badge fills with the first worker's state color, so its number
// needs an ink for every state. bg-accent and bg-danger carry theirs (the rules at the bottom of
// styles.css, which beat a text-<token> utility and which a skin may override for the badge); any other fill needs a text-<token> utility, and only @theme
// tokens have one.
const workerRows = readFileSync(join(root, "src/components/WorkerRows.tsx"), "utf8");
const themeTokens = new Set([...(css.match(/@theme\s*\{([^}]*)\}/)?.[1] ?? "").matchAll(/--color-([\w-]+)\s*:/g)].map(([, name]) => name));
const workerStatus = workerRows.match(/export const WORKER_STATUS = \{[\s\S]*?\} as const/)?.[0] ?? "";
const BADGE_PAIRS = [...workerStatus.matchAll(/dot: "bg-([\w-]+)", ink: "(?:text-([\w-]+))?"/g)].map(([, fill, ink]) => {
  const ruled = new RegExp(`^\\.bg-${fill}\\s*\\{[^}]*\\bcolor:`, "m").test(css);
  if (!ink && !ruled) throw new Error(`WORKER_STATUS bg-${fill} has no ink and no .bg-${fill} color rule in styles.css, so its badge number would inherit the toggle's gray`);
  if (ink && ruled) throw new Error(`WORKER_STATUS ink text-${ink} on bg-${fill} never applies: the .bg-${fill} rule in styles.css sets the color and wins; leave ink "" and override that rule`);
  if (ink && !themeTokens.has(ink)) throw new Error(`WORKER_STATUS ink text-${ink} is not a utility: only @theme colors have one (accent-ink and danger-ink come from the .bg-accent and .bg-danger rules)`);
  return [`--color-${ink ?? `${fill}-ink`}`, `--color-${fill}`, 4.5];
});
const badgeInk = new Map();
for (const [, selectors, token] of css.matchAll(/((?:\[data-skin="[\w-]+"\]\s+\[data-worker-badge\]\.bg-[\w-]+\s*,?\s*)+)\{\s*color:\s*var\((--color-[\w-]+)\)/g)) {
  for (const [, skin, fill] of selectors.matchAll(/\[data-skin="([\w-]+)"\]\s+\[data-worker-badge\]\.bg-([\w-]+)/g)) badgeInk.set(skin, (badgeInk.get(skin) ?? new Map()).set(`--color-${fill}`, token));
}
const showPaneButton = readFileSync(join(root, "src/components/ShowPaneButton.tsx"), "utf8");
if (!/data-worker-badge[^\n]*WORKER_STATUS\[first\.state\]\.ink/.test(showPaneButton)) throw new Error("the badge in src/components/ShowPaneButton.tsx must take WORKER_STATUS[first.state].ink: without it the number inherits the toggle's gray whatever the table says");
const statusCount = (workerStatus.match(/\bkey: "workers\./g) ?? []).length;
if (BADGE_PAIRS.length === 0 || BADGE_PAIRS.length !== statusCount) throw new Error(`WORKER_STATUS in src/components/WorkerRows.tsx: ${BADGE_PAIRS.length} of ${statusCount} states have a \`dot: "bg-x", ink: "..."\` pair, so the badge number cannot be measured on the rest`);

// Pairs taken from what the components render, not from what looks plausible:
// body copy sits on all five surfaces, the filled accent/danger buttons carry
// their own ink token, and the status colours are used as text on cards.
const SURFACES = ["--color-app", "--color-panel", "--color-raised", "--color-raised-hover", "--color-card", "--color-inset"];
const PAIRS = [
  ...SURFACES.map((s) => ["--color-ink", s, 4.5]),
  ...SURFACES.map((s) => ["--color-ink-secondary", s, 4.5]),
  ["--color-ink", "--color-bubble-user", 4.5],
  ["--color-accent-ink", "--color-accent", 4.5],
  ["--color-danger-ink", "--color-danger", 4.5],
  ["--color-accent-text", "--color-app", 4.5],
  ["--color-accent-text", "--color-panel", 4.5],
  ["--color-accent-text", "--color-card", 4.5],
  ["--color-danger", "--color-card", 4.5],
  ["--color-success", "--color-card", 4.5],
  ["--color-warning", "--color-card", 4.5],
  // borders and dots are UI components, not text — AA asks 3:1 of them
  ["--color-hairline", "--color-app", 1.5],
  ["--color-accent", "--color-app", 3],
  ["--color-scrollbar", "--color-app", 1.5],
  // The focus ring sits outside the control (outline-offset: 2px), so it
  // lands on whatever surface is behind it — a skin that inherits another
  // skin's ring keeps a colour that was never checked against its ground.
  // WCAG 1.4.11 asks 3:1 of a non-text indicator.
  ["--color-focus", "--color-app", 3],
  ["--color-focus", "--color-panel", 3],
  ["--color-focus", "--color-card", 3],
  // Surface against surface. Text contrast alone will not catch a skin that
  // gives two surfaces the same value: Atelier and Lagoon both defined
  // `raised` as the pure white they use for a card, so every chip, hover fill
  // and answered row painted in `raised` on a card was invisible while this
  // file stayed green. A surface is not text — it only has to be seen at all —
  // so the bar is a just-perceptible step rather than a WCAG ratio.
  //
  // `control` is measured against every surface it can land on, which is the
  // whole list: a tone chosen to clear the card and the panel drifted into
  // `inset` instead, and the badges inside an inset row went invisible again.
  ["--color-control", "--color-card", 1.06],
  ["--color-control", "--color-panel", 1.06],
  ["--color-control", "--color-app", 1.04],
  ["--color-control", "--color-inset", 1.04],
  ["--color-control", "--color-raised-hover", 1.04],
  ["--color-raised-hover", "--color-card", 1.04],
  ["--color-inset", "--color-card", 1.04],
  ["--color-card", "--color-app", 1.04],
  ["--color-panel", "--color-app", 1.03],
];

// ChatMarkdown paints fenced blocks with `bg-inset` and strips Shiki's pre
// background, so syntax colours sit on --color-inset. Code is 13px (body),
// so AA is 4.5:1. Skins without a remap keep the inline dark theme values. The
// emitted set is github-dark-default's tokenColors foregrounds plus
// editor.foreground, so a remapped skin fails until every emitted colour is
// covered.
const CODE_BLOCK_BG = "--color-inset";
const SYNTAX_MIN = 4.5;
const SYNTAX_SKINS = new Set(["atelier", "lagoon", "ledger", "vscode-dark"]);
const registry = readFileSync(join(root, "src/lib/skins.ts"), "utf8");
const readableIds = registry.match(/const READABLE_MESSAGE_SKIN_IDS\b[^;]*?(\[[^\]]+\])/);
if (!readableIds) throw new Error("Missing readable message skins");
const READABLE_SKINS = new Set(JSON.parse(readableIds[1]));

function githubDarkDefaultPath() {
  const pnpm = join(root, "node_modules", ".pnpm");
  if (existsSync(pnpm)) {
    for (const dir of readdirSync(pnpm)) {
      if (!dir.startsWith("@shikijs+themes@")) continue;
      const p = join(pnpm, dir, "node_modules", "@shikijs", "themes", "dist", "github-dark-default.mjs");
      if (existsSync(p)) return p;
    }
  }
  throw new Error("github-dark-default theme file not found");
}

function loadGithubDarkDefault() {
  const src = readFileSync(githubDarkDefaultPath(), "utf8");
  const mark = "JSON.parse(" + String.fromCharCode(34);
  const i = src.indexOf(mark);
  if (i === -1) throw new Error("github-dark-default: missing JSON.parse payload");
  let k = i + mark.length;
  let out = "";
  while (k < src.length) {
    const c = src[k];
    if (c === "\\") {
      out += src[k + 1];
      k += 2;
      continue;
    }
    if (c === "\"") break;
    out += c;
    k += 1;
  }
  return JSON.parse(out);
}

function emittedForegrounds(theme) {
  const set = new Set();
  for (const entry of theme.tokenColors ?? []) {
    const fg = entry.settings?.foreground;
    if (typeof fg === "string" && /^#[0-9a-fA-F]{6}$/.test(fg)) set.add(fg.toLowerCase());
  }
  const editor = theme.colors?.["editor.foreground"];
  if (typeof editor === "string" && /^#[0-9a-fA-F]{6}$/.test(editor)) set.add(editor.toLowerCase());
  return [...set].sort();
}

function parseCssRemaps(source) {
  const bySkin = new Map();
  for (const [, selectors, token] of source.matchAll(
    /([^{}]+)\{[^{}]*color:\s*var\((--color-syntax-[\w-]+|--color-ink)\)/gi,
  )) {
    const skins = [...selectors.matchAll(/\[data-skin="([a-z0-9-]+)"\]/gi)].map((m) => m[1]);
    if (selectors.includes("[data-readable-messages]")) skins.push(...READABLE_SKINS);
    const hexes = [
      ...selectors.matchAll(new RegExp("\\[style\\*=\"#([0-9a-fA-F]{6})\"", "gi")),
    ].map((m) => `#${m[1].toLowerCase()}`);
    for (const id of skins) {
      if (!bySkin.has(id)) bySkin.set(id, new Map());
      const map = bySkin.get(id);
      for (const hex of hexes) map.set(hex, token);
    }
  }
  return bySkin;
}

function unmappedEmittedHexes(cssSource, skinId, hexes) {
  const remaps = parseCssRemaps(cssSource);
  const skinRemaps = remaps.get(skinId) ?? new Map();
  return hexes.filter((hex) => !skinRemaps.has(hex));
}

function isLightSkin(tokens) {
  const app = tokens["--color-app"];
  if (!app || !/^#[0-9a-fA-F]{3,8}$/.test(app.trim())) return false;
  return luminance(parseHex(app)) > 0.5;
}

/** Each scene skin's still, from the rule that paints it behind the theme tile. */
function parseSceneStills(source) {
  const stills = new Map();
  for (const [, id, file] of source.matchAll(/\[data-skin="([a-z-]+)"\]\s*>\s*\[data-mini-thread\]\s*\{[^}]*url\("\.\/tiles\/([\w-]+\.jpg)"\)/g)) {
    stills.set(id, join(root, "src/scenes/tiles", file));
  }
  return stills;
}

/** The token a scene gives the icon button `marker` as its backing, if a rule does. */
function iconBacking(source, marker) {
  for (const [, selector, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selector.includes(marker)) continue;
    const token = body.match(/background(?:-color)?:\s*var\((--color-[\w-]+)\)/)?.[1];
    if (token) return token;
  }
  return null;
}

// Header icons that float straight on the scene on the phone.
// `spot` names the box in scripts/phone-backdrops.json that the icon sits over: measured on the live scenes at 360 and 390 for each side the drawer opens from, because a still cannot say where a scene puts its moon on a phone.
const SCENE_ICONS = [
  { name: "phone menu", marker: "[data-phone-menu]", spot: "menu", paint: "color", ink: "--color-ink-secondary", min: 3 },
  { name: "side pane toggle", marker: "[data-show-pane-button]", spot: "toggle", paint: "color", ink: "--color-ink-secondary", min: 3 },
  { name: "unread dot", marker: "[data-menu-unread]", spot: "dot", paint: "background", ink: "--color-accent", min: 3 },
];

function sharpPath() {
  const pnpm = join(root, "node_modules", ".pnpm");
  if (existsSync(pnpm)) {
    for (const dir of readdirSync(pnpm)) {
      if (dir.startsWith("sharp@")) return join(pnpm, dir, "node_modules", "sharp");
    }
  }
  throw new Error("sharp not found: it decodes the scene stills");
}

/** A selector list split at its top-level commas (a comma inside :is() or :not() stays). */
function splitSelectors(list) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      parts.push(list.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(list.slice(from));
  return parts;
}

/** What a scene rule's selector asks of the icon: the drawer side it names and whether it needs a painted scene or a closed terminal. A condition this check cannot evaluate throws, so a rule can never be matched by text alone. */
function ruleConditions(selector, marker, id) {
  const sceneFollows = ":is(:has(~ main[data-scene]), :has(~ * main[data-scene]))";
  const rest = selector
    .replaceAll("[data-scene-painted]", "")
    .replaceAll(":not([data-terminal-covers])", "")
    .replaceAll(":not([data-forum])", "")
    .replaceAll(marker, "")
    .replaceAll(`[data-skin="${id}"]`, "")
    .replace(/\[data-side="(?:left|right)"\]/, "")
    .replaceAll(sceneFollows, "")
    .replaceAll("main[data-scene]", "")
    .replace(/>\s*svg/, "");
  if (/[[:]/.test(rest)) throw new Error(`scene rule "${selector.trim()}" has a condition scripts/check-skin-contrast.mjs cannot evaluate: add it to ruleConditions or drop it`);
  return {
    side: selector.match(/\[data-side="(left|right)"\]/)?.[1] ?? null,
    painted: selector.includes("[data-scene-painted]"),
    closedTerminal: selector.includes(":not([data-terminal-covers])"),
  };
}

/** The token a scene rule paints the icon `marker` with on skin `id`, drawer side `side` and `state` ({painted, covers}): its `color`, or its `background` for a filled mark. Like the cascade: a rule naming `[data-side]` applies to that side only and beats a general one, and among equals the later rule wins. */
function iconInk(source, marker, id, side, paint = "color", state = { painted: true, covers: false }) {
  const property = paint === "background" ? "background(?:-color)?" : "color";
  const declared = new RegExp(`(?:^|[;\\s])${property}:\\s*var\\((--color-[\\w-]+)\\)`);
  let general = null;
  let sided = null;
  for (const [, list, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const token = body.match(declared)?.[1];
    if (!token) continue;
    for (const selector of splitSelectors(list)) {
      if (!selector.includes(marker) || !selector.includes(`[data-skin="${id}"]`)) continue;
      const need = ruleConditions(selector, marker, id);
      if (need.side && need.side !== side) continue;
      if (need.painted && !state.painted) continue;
      if (need.closedTerminal && state.covers) continue;
      if (need.side) sided = token;
      else general = token;
    }
  }
  return sided ?? general;
}

/** A token's value on the skin; a token the skin does not define fails loudly, since contrast() of nothing never fails. */
function tokenHex(tokens, token, id) {
  if (!tokens[token]) throw new Error(`${id}: scene rule uses ${token}, which the skin does not define`);
  return tokens[token];
}

/** The scene CSS as the phone sees it: rules that only start at the 768px desktop breakpoint are dropped. */
function phoneCss(source) {
  const at = "@media (min-width: 768px)";
  let out = source;
  for (let start = out.indexOf(at); start !== -1; start = out.indexOf(at)) {
    let depth = 0;
    let end = out.indexOf("{", start);
    for (; end < out.length; end++) {
      if (out[end] === "{") depth++;
      else if (out[end] === "}" && --depth === 0) break;
    }
    out = out.slice(0, start) + out.slice(end + 1);
  }
  return out;
}

const DRAWER_SIDES = ["left", "right"];
const PHONE_WIDTHS = [360, 390];
// Beyond the painted scene: its WebGL gradient fallback (and the moments before it paints) runs from the app to the panel color, and the phone terminal covers the chat in the panel color.
const STATES = [
  { label: "scene", painted: true, covers: false },
  { label: "scene not painted", painted: false, covers: false },
  { label: "terminal open", painted: true, covers: true, only: ["phone menu", "unread dot"] },
];

/** Icon ink over what sits behind it on the phone, per drawer side, phone width and state: the backing the scene paints, else the median pixel measured there (the painted scene) or the skin's own colors. Every drawer side and phone width must be measured. */
function sceneIconProblems(id, tokens, stills, source, backdrops) {
  if (!stills.get(id)) return [];
  const measured = backdrops[id];
  if (!measured) throw new Error(`${id} has no entry in scripts/phone-backdrops.json: run scripts/measure-phone-backdrops.mjs`);
  const phone = phoneCss(source);
  const problems = [];
  for (const icon of SCENE_ICONS) {
    const backingToken = icon.paint === "color" ? iconBacking(phone, icon.marker) : null;
    for (const drawer of DRAWER_SIDES) {
      for (const state of STATES) {
        if (state.only && !state.only.includes(icon.name)) continue;
        const inkToken = iconInk(phone, icon.marker, id, drawer, icon.paint, state) ?? icon.ink;
        const behinds = [];
        if (backingToken) behinds.push([`${backingToken}`, tokenHex(tokens, backingToken, id)]);
        else if (!state.painted) for (const token of ["--color-app", "--color-panel"]) behinds.push([token, tokenHex(tokens, token, id)]);
        else if (state.covers) behinds.push(["--color-panel", tokenHex(tokens, "--color-panel", id)]);
        else {
          for (const width of PHONE_WIDTHS) {
            const behind = measured[drawer]?.[width]?.[icon.spot];
            if (!behind) throw new Error(`${id} (drawer ${drawer}, ${width}px) has no ${icon.spot} backdrop in scripts/phone-backdrops.json: run scripts/measure-phone-backdrops.mjs`);
            behinds.push([`scene pixel ${behind} at ${width}px`, behind]);
          }
        }
        for (const [behindName, behind] of behinds) {
          const ratio = contrast(tokenHex(tokens, inkToken, id), behind);
          if (ratio < icon.min) problems.push({ icon: `${icon.name} (drawer ${drawer}, ${state.label})`, ink: inkToken, behind: behindName, ratio, min: icon.min });
        }
      }
    }
  }
  return problems;
}

export { parseCssRemaps, unmappedEmittedHexes, parseSceneStills, iconBacking, iconInk, sceneIconProblems, sharpPath };

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(resolve(entry))).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const skins = parseSkins(css);
  const emitted = emittedForegrounds(loadGithubDarkDefault());
  const remaps = parseCssRemaps(css);
  const diffRows = [...css.matchAll(/\.term-step \[data-term-row="(add|remove)"\]\s*\{\s*background:\s*color-mix\(in srgb, var\((--color-\w+)\) (\d+)%, var\(--color-app\)\)/g)];
  if (diffRows.length !== 2) throw new Error("Missing readable Work Steps backgrounds");
  const stills = parseSceneStills(sceneCss);
  const backdrops = JSON.parse(readFileSync(join(root, "scripts/phone-backdrops.json"), "utf8"));
  // Midnight is shipped as a faithful copy of upstream, contrast gaps included;
  // it is reported but not allowed to fail the run.
  const ADVISORY = new Set(["midnight"]);

  let failed = false;
  for (const [id, tokens] of skins) {
    const problems = [];
    const missing = [];
    let measured = 0;
    const badgePairs = BADGE_PAIRS.map(([fg, bg, min]) => [badgeInk.get(id)?.get(bg) ?? fg, bg, min]);
    const pairs = [...PAIRS, ...badgePairs];
    const minima = new Map();
    if (READABLE_SKINS.has(id)) {
      pairs.push(
        [tokens["--color-reply"] ? "--color-reply" : "--color-ink", "--color-app", 7, "prose"],
        [id === "terminal-dracula" ? "--color-ink" : "--color-accent-text", "--color-app", 7, "prose"],
        ["--color-ink-secondary", "--color-app", 4.5, "steps"],
        ["--color-danger", "--color-app", 4.5, "steps"],
        ["--color-ink", CODE_BLOCK_BG, SYNTAX_MIN, "code"],
      );
      if (tokens["--color-step"]) pairs.push(["--color-step", "--color-app", 4.5, "steps"]);
      for (const [, row, tint, percent] of diffRows) {
        const { r, g, b } = flatten({ ...parseHex(tokens[tint]), a: Number(percent) / 100 }, parseHex(tokens["--color-app"]));
        tokens[row] = "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
        pairs.push(["--color-ink-secondary", row, 4.5, "steps"]);
      }
      const syntax = remaps.get(id);
      for (const hex of emitted) pairs.push([syntax?.get(hex) ?? hex, CODE_BLOCK_BG, SYNTAX_MIN, "code"]);
    }
    if (isLightSkin(tokens) || SYNTAX_SKINS.has(id)) {
      const skinRemaps = remaps.get(id) ?? new Map();
      for (const hex of emitted) {
        const token = skinRemaps.get(hex);
        if (!token) {
          missing.push(`unmapped github-dark-default ${hex}`);
          continue;
        }
        pairs.push([token, CODE_BLOCK_BG, SYNTAX_MIN]);
      }
    }
    for (const pair of pairs) {
      const [fg, bg, min, group] = pair;
      // A pair we cannot measure is reported, never silently skipped: an
      // unmeasured pair used to be counted as a passing one.
      const ink = fg.startsWith("#") ? fg : tokens[fg];
      if (!ink || !tokens[bg]) {
        missing.push(!ink ? fg : bg);
        continue;
      }
      measured++;
      const ratio = contrast(ink, tokens[bg]);
      if (group) minima.set(group, Math.min(minima.get(group) ?? Infinity, ratio));
      if (ratio < min) problems.push({ fg, bg, ratio, min, badge: badgePairs.includes(pair) });
    }
    if (minima.size) console.log(id, ...[...minima].map(([group, ratio]) => `${group} ${ratio.toFixed(2)}:1`));
    const iconProblems = sceneIconProblems(id, tokens, stills, sceneCss, backdrops);
    const advisory = ADVISORY.has(id);
    if (missing.length) {
      console.log(`✗ ${id} — undefined token(s): ${[...new Set(missing)].join(", ")}`);
      if (!advisory) failed = true;
    }
    for (const { icon, ink, behind, ratio, min } of iconProblems) {
      console.log(`✗ ${id} — header ${icon} is unreadable: ${ink} on ${behind} is ${ratio.toFixed(2)}:1 (needs ${min}:1)`);
      failed = true;
    }
    if (problems.length === 0) {
      if (!missing.length && !iconProblems.length) console.log(`✓ ${id} — ${measured} pairs, none below target`);
      continue;
    }
    console.log(`${advisory ? "~" : "✗"} ${id}${advisory ? " (advisory — upstream copy)" : ""}`);
    for (const { fg, bg, ratio, min } of problems) {
      console.log(`    ${fg} on ${bg}: ${ratio.toFixed(2)}:1 (needs ${min}:1)`);
    }
    // the badge is ours, not upstream's: Midnight's advisory pass does not cover it
    if (!advisory || problems.some((p) => p.badge)) failed = true;
  }

  process.exit(failed ? 1 : 0);
}
