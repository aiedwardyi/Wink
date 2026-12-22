// The native window chrome that CSS cannot reach, per skin. Everything the
// renderer paints follows `[data-skin]` in src/styles.css; the Windows
// caption-button overlay and the window's own background are drawn by the
// main process and have to be told the same colours. The values mirror each
// skin's `--color-app` (the header strip is `bg-app`) and, for the symbols,
// its `--color-ink-secondary` — flattened to opaque hex because the overlay
// accepts no alpha. Keep in step with src/styles.css and src/lib/skins.ts.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SKIN_CHROME = Object.freeze({
  wink: Object.freeze({ color: "#0b0f1c", symbolColor: "#a8b0d0" }),
  "wink-cyber": Object.freeze({ color: "#0b0f1c", symbolColor: "#a8b0d0" }),
  "wink-violet": Object.freeze({ color: "#0b0f1c", symbolColor: "#a8b0d0" }),
  "wink-black": Object.freeze({ color: "#000000", symbolColor: "#a4abc6" }),
  "wink-day": Object.freeze({ color: "#eeebf7", symbolColor: "#545b7c" }),
  midnight: Object.freeze({ color: "#070707", symbolColor: "#b5b5b5" }),
  atelier: Object.freeze({ color: "#f0e9de", symbolColor: "#615b50" }),
  foundry: Object.freeze({ color: "#100e0b", symbolColor: "#b0a696" }),
  lagoon: Object.freeze({ color: "#dfeceb", symbolColor: "#4d5c5b" }),
  ledger: Object.freeze({ color: "#e9e9e9", symbolColor: "#575757" }),
  "catppuccin-frappe": Object.freeze({ color: "#303446", symbolColor: "#b5bfe2" }),
  "tokyo-night": Object.freeze({ color: "#1a1b26", symbolColor: "#a9b1d6" }),
  vesper: Object.freeze({ color: "#101010", symbolColor: "#a0a0a0" }),
  onyx: Object.freeze({ color: "#000000", symbolColor: "#a8a6a3" }),
  peach: Object.freeze({ color: "#000000", symbolColor: "#a4a9b3" }),
  coral: Object.freeze({ color: "#000000", symbolColor: "#aaa6a5" }),
  dracula: Object.freeze({ color: "#282a36", symbolColor: "#a4abcc" }),
  cobalt: Object.freeze({ color: "#292a2b", symbolColor: "#bcaafe" }),
  gruvbox: Object.freeze({ color: "#282828", symbolColor: "#d5c4a1" }),
  kanagawa: Object.freeze({ color: "#1f1f28", symbolColor: "#9cabca" }),
  hurtado: Object.freeze({ color: "#000000", symbolColor: "#b5d5ff" }),
  "rose-pine": Object.freeze({ color: "#191724", symbolColor: "#908caa" }),
  nord: Object.freeze({ color: "#2e3440", symbolColor: "#d8dee9" }),
  "github-dimmed": Object.freeze({ color: "#22272e", symbolColor: "#adbac7" }),
  tui: Object.freeze({ color: "#0c0c0c", symbolColor: "#a0a0a0" }),
  "tui-black": Object.freeze({ color: "#000000", symbolColor: "#9a9a9a" }),
  "tui-amber": Object.freeze({ color: "#1a1a1a", symbolColor: "#aaa7a0" }),
  "tui-ice": Object.freeze({ color: "#000000", symbolColor: "#8aa8b8" }),
  "tui-slate": Object.freeze({ color: "#000000", symbolColor: "#8a8a8a" }),
  "tui-smoke": Object.freeze({ color: "#000000", symbolColor: "#8a8680" }),
  terminal: Object.freeze({ color: "#0a0a0b", symbolColor: "#9195a0" }),
  "terminal-dracula": Object.freeze({ color: "#282a36", symbolColor: "#a4abcc" }),
  "terminal-ice": Object.freeze({ color: "#000000", symbolColor: "#8aa8b8" }),
  "terminal-gray": Object.freeze({ color: "#22272e", symbolColor: "#b0bdca" }),
  "paper-tape": Object.freeze({ color: "#f3eddc", symbolColor: "#5a5446" }),
  logfile: Object.freeze({ color: "#0e0f11", symbolColor: "#8a909a" }),
  multiplexer: Object.freeze({ color: "#0d1014", symbolColor: "#8f9aa8" }),
  modal: Object.freeze({ color: "#0b0c14", symbolColor: "#8d92b8" }),
  "vscode-dark": Object.freeze({ color: "#1e1e1e", symbolColor: "#a7a7a7" }),
  "studio-gray": Object.freeze({ color: "#242424", symbolColor: "#b8b8b8" }),
  "steel-gray": Object.freeze({ color: "#2b3038", symbolColor: "#b9c3d0" }),
  claude: Object.freeze({ color: "#171615", symbolColor: "#b8b0a6" }),
  precision: Object.freeze({ color: "#121316", symbolColor: "#a3a7b3" }),
  "precision-arcade": Object.freeze({ color: "#121316", symbolColor: "#a3a7b3" }),
  "precision-arcade-light": Object.freeze({ color: "#ffffff", symbolColor: "#555d70" }),
  "mono-hud": Object.freeze({ color: "#08090b", symbolColor: "#a3a7b1" }),
  "servo-gray": Object.freeze({ color: "#353a42", symbolColor: "#c4cbd3" }),
  notebook: Object.freeze({ color: "#ffffff", symbolColor: "#686862" }),
  messenger: Object.freeze({ color: "#f8f9fb", symbolColor: "#606671" }),
  astra: Object.freeze({ color: "#f8f9fb", symbolColor: "#606671" }),
  "astra-dark": Object.freeze({ color: "#0b0e19", symbolColor: "#c6cfe4" }),
  community: Object.freeze({ color: "#313338", symbolColor: "#b5bac1" }),
  "community-light": Object.freeze({ color: "#ebedef", symbolColor: "#4e5058" }),
  "code-review": Object.freeze({ color: "#ffffff", symbolColor: "#59636e" }),
  blueprint: Object.freeze({ color: "#eaf2fa", symbolColor: "#4f6680" }),
  "blueprint-gray": Object.freeze({ color: "#3a414a", symbolColor: "#d8e0e8" }),
  "blueprint-charcoal": Object.freeze({ color: "#1f252c", symbolColor: "#b7c4d0" }),
  instrument: Object.freeze({ color: "#15181c", symbolColor: "#a3acb7" }),
  matte: Object.freeze({ color: "#1c1b19", symbolColor: "#b3ab9f" }),
  carbon: Object.freeze({ color: "#0b0c0d", symbolColor: "#939da7" }),
  pewter: Object.freeze({ color: "#3a3d41", symbolColor: "#c9ced4" }),
  "pewter-dusk": Object.freeze({ color: "#2a2c2f", symbolColor: "#c0c6cc" }),
  "pewter-night": Object.freeze({ color: "#18191b", symbolColor: "#b1b7be" }),
  coal: Object.freeze({ color: "#121315", symbolColor: "#a8adb3" }),
  folio: Object.freeze({ color: "#232528", symbolColor: "#b5b8bd" }),
  inkwell: Object.freeze({ color: "#0a0b0d", symbolColor: "#8a929e" }),
  graphite: Object.freeze({ color: "#26282c", symbolColor: "#abb0b7" }),
  merlot: Object.freeze({ color: "#150c0f", symbolColor: "#c4b6ba" }),
  "precision-dimmed": Object.freeze({ color: "#121316", symbolColor: "#a3a7b3" }),
  bronze: Object.freeze({ color: "#181512", symbolColor: "#b4ada3" }),
  "dim-sand": Object.freeze({ color: "#c2b49a", symbolColor: "#43392b" }),
  "lagoon-night": Object.freeze({ color: "#0b242a", symbolColor: "#9fc2c0" }),
  snow: Object.freeze({ color: "#eeebf7", symbolColor: "#545b7c" }),
  "snow-night": Object.freeze({ color: "#121316", symbolColor: "#a3a7b3" }),
  "neon-grid": Object.freeze({ color: "#100c25", symbolColor: "#b6abdc" }),
  "samurai-ink": Object.freeze({ color: "#0c0c0d", symbolColor: "#b3b0a8" }),
  "night-rain": Object.freeze({ color: "#0a0b1a", symbolColor: "#aeb3dd" }),
  warp: Object.freeze({ color: "#080a18", symbolColor: "#a9b4dc" }),
  circuit: Object.freeze({ color: "#08111f", symbolColor: "#a3bedf" }),
  "glass-waves": Object.freeze({ color: "#070914", symbolColor: "#b4b8d8" }),
  "event-horizon": Object.freeze({ color: "#080710", symbolColor: "#e9e4f7" }),
  "sky-palace": Object.freeze({ color: "#edf6fc", symbolColor: "#0c2134" }),
});

const DEFAULT_SKIN = "ledger";
// Mirrors the first-run system pick in src/lib/skins.ts.
function systemSkin(dark) {
  return dark === false ? "precision-arcade-light" : "precision-arcade";
}

const LIGHT_SKINS = new Set(["atelier", "lagoon", "ledger", "notebook", "messenger", "astra", "precision-arcade-light", "community-light", "code-review", "blueprint", "wink-day", "paper-tape", "dim-sand", "snow", "sky-palace"]);
const SKIN_PREFERENCE_FILE = "skin-preference.json";
const LOCAL_STORAGE_DIR = path.join("Local Storage", "leveldb");
const OMB_SKIN_MARKER = Buffer.from("omb-skin");
const KNOWN_SKIN_RE =
  /^(wink-cyber|wink-violet|wink-black|wink-day|wink|midnight|atelier|foundry|lagoon-night|lagoon|ledger|catppuccin-frappe|catppuccin-mocha|tokyo-night|vesper|onyx|peach|coral|dracula|cobalt|gruvbox|kanagawa|hurtado|rose-pine|nord|github-dimmed|tui-black|tui-amber|tui-ice|tui-slate|tui-smoke|tui|terminal-dracula|terminal-ice|terminal-gray|terminal|paper-tape|logfile|multiplexer|modal|vscode-dark|studio-gray|steel-gray|claude|precision-arcade-light|precision-arcade|precision-dimmed|precision|mono-hud|servo-gray|notebook|messenger|astra-dark|astra|community-light|community|code-review|blueprint|blueprint-gray|blueprint-charcoal|instrument|matte|carbon|pewter|pewter-dusk|pewter-night|coal|folio|inkwell|graphite|merlot|moss|bronze|dim-sand|snow-night|snow|neon-grid|samurai-ink|night-rain|warp|circuit|glass-waves|event-horizon|sky-palace)(?![A-Za-z0-9_-])/;
const MAX_SKIN_ID_LEN = Math.max(...Object.keys(SKIN_CHROME).map((id) => id.length));

function migrateSkin(skin) {
  if (skin === "catppuccin-mocha") return "catppuccin-frappe";
  if (skin === "tui-commander") return "tui-slate";
  if (skin === "tui-vga") return "tui-smoke";
  if (skin === "moss") return "merlot";
  return skin;
}

/** The chrome colours for a skin id sent by the renderer. Anything that is
 * not a known skin — a renamed skin, a stale value, a non-string — falls
 * back to Ledger rather than throwing, because the renderer has already
 * painted and a wrong overlay is recoverable while a broken IPC is not. */
function skinChrome(skin) {
  const resolved = migrateSkin(skin);
  return Object.hasOwn(SKIN_CHROME, resolved) ? SKIN_CHROME[resolved] : SKIN_CHROME[DEFAULT_SKIN];
}

/** True when the id names a skin this module knows. A non-string coerces to a
 * property key that cannot match a skin id, so it answers false without a
 * separate type guard. */
function isKnownSkin(skin) {
  return Object.hasOwn(SKIN_CHROME, migrateSkin(skin));
}

/** Windows caption glyphs and DWM follow nativeTheme; light skins need
 * `light` or the symbols stay Midnight-on-Midnight. Unknown or missing ids
 * follow DEFAULT_SKIN, the same fallback skinChrome uses. */
function skinThemeSource(skin) {
  const resolved = migrateSkin(skin);
  const id = Object.hasOwn(SKIN_CHROME, resolved) ? resolved : DEFAULT_SKIN;
  return LIGHT_SKINS.has(id) ? "light" : "dark";
}

function preferencePath(userDataDir) {
  return path.join(userDataDir, SKIN_PREFERENCE_FILE);
}

function readSkinPreferenceFile(userDataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(preferencePath(userDataDir), "utf8"));
    const skin = migrateSkin(parsed?.skin);
    if (isKnownSkin(skin)) return skin;
  } catch {
    /* missing or unreadable — try Chromium localStorage next */
  }
  return null;
}

/** Last-match scan of Chromium localStorage logs for the renderer key
 * `omb-skin`. The main process cannot read localStorage through Electron
 * APIs at window-create time, but the previous run left the value on disk
 * in Local Storage/leveldb. Binary separators around the key are skipped;
 * compacted records may miss — the preference file covers that after the
 * first desktop:skin. */
function extractOmbSkin(bytes) {
  let found = null;
  let from = 0;
  while (from <= bytes.length - OMB_SKIN_MARKER.length) {
    const at = bytes.indexOf(OMB_SKIN_MARKER, from);
    if (at === -1) break;
    let i = at + OMB_SKIN_MARKER.length;
    while (i < bytes.length && bytes[i] < 0x20) i += 1;
    const slice = bytes.toString("utf8", i, Math.min(bytes.length, i + MAX_SKIN_ID_LEN + 1));
    const match = slice.match(KNOWN_SKIN_RE);
    if (match) found = migrateSkin(match[1]);
    from = at + OMB_SKIN_MARKER.length;
  }
  return found;
}

function readSkinFromChromiumLocalStorage(userDataDir) {
  const dir = path.join(userDataDir, LOCAL_STORAGE_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let found = null;
  for (const name of names) {
    if (!/\.(log|ldb|sst)$/i.test(name)) continue;
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(dir, name));
    } catch {
      continue;
    }
    const extracted = extractOmbSkin(bytes);
    if (extracted) found = extracted;
  }
  return found;
}

/** The skin id the renderer last stored (omb-skin) and mirrored over
 * desktop:skin. Preference file wins; Chromium localStorage is the
 * upgrade path for a saved Ledger (or any skin) that has not been
 * written to userData yet. */
function readPersistedSkin(userDataDir) {
  if (typeof userDataDir !== "string" || !userDataDir) return null;
  return readSkinPreferenceFile(userDataDir) ?? readSkinFromChromiumLocalStorage(userDataDir);
}

/** The skin a window starts on: the saved one, else the system's (see systemSkin). */
function savedOrSystemSkin(userDataDir, dark) {
  return readPersistedSkin(userDataDir) ?? systemSkin(dark);
}

// Family names only, so the value can sit in a style attribute or a <style> block of a native page.
const UI_FONT_RE = /^[\w '",.-]{1,500}$/;

function uiFont(raw) {
  return Object.prototype.toString.call(raw) === "[object String]" && UI_FONT_RE.test(raw.trim()) ? raw.trim().replaceAll('"', "'") : null;
}

/** `font` is the face list the renderer shows for this skin, kept for the pages main paints before it loads. */
function writePersistedSkin(userDataDir, skin, font) {
  if (typeof userDataDir !== "string" || !userDataDir || !isKnownSkin(skin)) return;
  fs.mkdirSync(userDataDir, { recursive: true });
  const ui = uiFont(font);
  fs.writeFileSync(preferencePath(userDataDir), `${JSON.stringify(ui ? { skin, font: ui } : { skin })}\n`, "utf8");
}

/** The face list the renderer last reported for `skin`, or null when it reported none or wore another skin. */
function readPersistedFont(userDataDir, skin) {
  try {
    const parsed = JSON.parse(fs.readFileSync(preferencePath(userDataDir), "utf8"));
    return migrateSkin(parsed?.skin) === migrateSkin(skin) ? uiFont(parsed.font) : null;
  } catch {
    return null;
  }
}

const NATIVE_FONT_SCHEME = "wink-font";
const variableFonts = [
  "Atkinson Hyperlegible Next", "Geist", "IBM Plex Sans", "JetBrains Mono", "Lexend",
  "Literata", "Manrope", "Nunito", "Space Grotesk",
];
const bundledFonts = [
  ...variableFonts.map((family) => [family, `${family.replaceAll(" ", "")}-Variable.woff2`, "1 1000"]),
  ["Inconsolata", "Inconsolata-Var.ttf", "200 900"],
  ["Ubuntu Mono", "UbuntuMono-Regular.ttf", "400"],
  ["Ubuntu Mono", "UbuntuMono-Bold.ttf", "700"],
  ["Share Tech Mono", "ShareTechMono-Regular.ttf", "400"],
  ["M PLUS 1 Code", "MPLUS1Code-Variable.ttf", "100 700"],
  ["Anonymous Pro", "AnonymousPro-Regular.ttf", "400"],
  ["Anonymous Pro", "AnonymousPro-Bold.ttf", "700"],
  ["NanumGothicCoding", "NanumGothicCoding-Regular.ttf", "400"],
  ["NanumGothicCoding", "NanumGothicCoding-Bold.ttf", "700"],
];
const fontUrl = (file) => `${NATIVE_FONT_SCHEME}://bundle/${file}`;
const fontFiles = new Map(bundledFonts.map(([, file]) => [fontUrl(file), file]));
const fontBytes = new Map();

// Both window sessions can fetch the shipped faces from their opaque data: pages.
function serveNativeFonts(protocol, fontsDir) {
  if (protocol.isProtocolHandled(NATIVE_FONT_SCHEME)) return;
  protocol.handle(NATIVE_FONT_SCHEME, async ({ url, method }) => {
    const file = fontFiles.get(url);
    if (!file || method !== "GET") return new Response(null, { status: 404 });
    const fullPath = path.join(fontsDir, file);
    if (!fontBytes.has(fullPath)) fontBytes.set(fullPath, fs.promises.readFile(fullPath).catch(() => null));
    const bytes = await fontBytes.get(fullPath);
    if (!bytes) return new Response(null, { status: 404 });
    const type = file.endsWith(".ttf") ? "font/ttf" : "font/woff2";
    return new Response(bytes, { headers: { "Content-Type": type, "Access-Control-Allow-Origin": "*" } });
  });
}

function luminance(hex) {
  return hex.slice(1).match(/../g).reduce((sum, channel, index) => {
    const value = Number.parseInt(channel, 16) / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + [0.2126, 0.7152, 0.0722][index] * linear;
  }, 0);
}

function readableDanger(danger, { color, symbolColor }) {
  if (typeof danger !== "string" || !/^#[\da-f]{6}$/i.test(danger)) return symbolColor;
  const ground = luminance(color);
  const ink = luminance(danger);
  return (Math.max(ground, ink) + 0.05) / (Math.min(ground, ink) + 0.05) >= 4.5 ? danger : symbolColor;
}

/**
 * How the window's own pages (boot, a PC's connecting, link and failure pages) look in `skin`: its ground and
 * ink, the face list the app shows, and a <style> with that face and the app's dialog heading (20px semibold).
 */
function nativePageLook(skin, font, danger) {
  const families = font.split(",").map((family) => family.trim().replace(/^'(.*)'$/, "$1"));
  const faces = bundledFonts
    .filter(([family]) => families.includes(family))
    .map(([family, file, weight]) => `@font-face{font-family:'${family}';src:url(${fontUrl(file)}) format('${file.endsWith(".ttf") ? "truetype" : "woff2"}');font-weight:${weight};font-display:swap}`)
    .join("");
  const type = skin === "tui" ? ';font-weight:500;font-variation-settings:"wdth" 106' : skin === "tui-ice" ? ";font-weight:450" : "";
  const chrome = skinChrome(skin);
  return {
    ...chrome,
    dangerColor: readableDanger(danger, chrome),
    scheme: skinThemeSource(skin),
    font,
    style: `<style>${faces}body{font-family:${font}${type}}h2{font-size:20px;font-weight:600;letter-spacing:-0.02em;overflow-wrap:anywhere}</style>`,
  };
}

module.exports = {
  SKIN_CHROME,
  DEFAULT_SKIN,
  systemSkin,
  skinChrome,
  isKnownSkin,
  skinThemeSource,
  extractOmbSkin,
  readPersistedSkin,
  readPersistedFont,
  NATIVE_FONT_SCHEME,
  serveNativeFonts,
  nativePageLook,
  savedOrSystemSkin,
  writePersistedSkin,
};
