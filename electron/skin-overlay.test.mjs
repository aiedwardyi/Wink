import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  SKIN_CHROME,
  DEFAULT_SKIN,
  systemSkin,
  skinChrome,
  isKnownSkin,
  skinThemeSource,
  extractOmbSkin,
  readPersistedSkin,
  readPersistedFont,
  nativePageLook,
  NATIVE_FONT_SCHEME,
  serveNativeFonts,
  savedOrSystemSkin,
  writePersistedSkin,
} = require("./skin-overlay.cjs");

const here = dirname(fileURLToPath(import.meta.url));
const css = ["../src/styles.css", "../src/skins/fresh-dark.css", "../src/skins/tui.css"].map((file) => readFileSync(join(here, file), "utf8")).join("\n");
const skinIds = readFileSync(join(here, "../src/lib/skins.ts"), "utf8");
const { deviceLinkPage } = require("./device-window.cjs");

const scratchDirs = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "omb-skin-"));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (scratchDirs.length) {
    rmSync(scratchDirs.pop(), { recursive: true, force: true });
  }
});

// The value CSS defines for one custom property inside one skin's block, alone or first in a shared list.
function cssToken(skin, name) {
  const block = (css.match(new RegExp(`\\[data-skin="${skin}"\\]\\s*\\{([^}]*)\\}`)) ?? css.match(new RegExp(`\\[data-skin="${skin}"\\](?:,\\s*\\[data-skin="[a-z-]+"\\])+\\s*\\{([^}]*)\\}`)))?.[1] ?? "";
  return block.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]+)`))?.[1]?.toLowerCase() ?? null;
}

describe("skin overlay chrome", () => {
  it("covers exactly the skins the renderer ships", () => {
    // SKIN_IDS is the source of truth (src/lib/skins.ts); a skin added there
    // without a chrome entry here would leave that skin's caption buttons on
    // the previous colour: the black caption block again, but for a new skin.
    const registered = [...skinIds.matchAll(/"([a-z-]+)"/g)]
      .map(([, id]) => id)
      .filter((id) => css.includes(`[data-skin="${id}"]`));
    expect(new Set(registered)).toEqual(new Set(Object.keys(SKIN_CHROME)));
  });

  it("matches each skin's --color-app (the header strip is bg-app)", () => {
    for (const [skin, chrome] of Object.entries(SKIN_CHROME)) {
      expect(chrome.color.toLowerCase()).toBe(cssToken(skin, "--color-app"));
    }
  });

  it("restores light window controls for sky-palace", () => {
    expect(isKnownSkin("sky-palace")).toBe(true);
    expect(extractOmbSkin(Buffer.from("omb-skin\u0000\u0001sky-palace\u0000"))).toBe("sky-palace");
    expect(skinThemeSource("sky-palace")).toBe("light");
    expect(skinChrome("sky-palace")).toEqual({ color: "#edf6fc", symbolColor: "#0c2134" });
  });

  it("uses opaque symbol colours the overlay can accept", () => {
    // The Windows overlay rejects alpha, so every symbolColor must be a plain
    // 6-digit hex even though the CSS ink tokens may carry an alpha byte.
    for (const chrome of Object.values(SKIN_CHROME)) {
      expect(chrome.symbolColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("recolors the window ground and shows a waiting Windows window", () => {
    // 61b9905's desktop:skin handler returned isKnownSkin and did nothing
    // else, so a saved light skin sat behind Midnight #070707 until the 5s
    // fallback. The handler has to call skinChrome + setBackgroundColor +
    // show, and on Windows also recolor the titleBarOverlay.
    const main = readFileSync(join(here, "main.mjs"), "utf8");
    const handler = main.match(/ipcMain\.handle\("desktop:skin",[\s\S]*?\n\}\);/)?.[0] ?? "";
    expect(handler).toContain("skinChrome");
    expect(handler).toContain("setBackgroundColor");
    expect(handler).toContain("nativeTheme.themeSource");
    expect(handler).toContain(".show()");
    expect(handler).toContain("writePersistedSkin");
    expect(handler).toContain("applyWindowsTitleBarOverlay");
    expect(handler).toContain("win !== mainWindow");
  });

  it("paints connecting-page ink from the skin's symbolColor", () => {
    const main = readFileSync(join(here, "main.mjs"), "utf8");
    const href = main.slice(
      main.indexOf("function connectingPageHref"),
      main.indexOf("function packagedWindowHref"),
    );
    expect(href).toContain("look.symbolColor");
    expect(href).toContain("color: look.symbolColor");
  });

  it("shows from the persisted skin at create, not after renderer IPC", () => {
    // Visual QA: first visible frame was Ledger gray, but only after the
    // 5s desktop:skin fallback. createWindow must read the stored skin,
    // paint nativeTheme + backgroundColor, then show() without waiting.
    const main = readFileSync(join(here, "main.mjs"), "utf8");
    expect(main).toContain("savedOrSystemSkin(app.getPath(\"userData\"), nativeTheme.shouldUseDarkColors)");
    expect(main).toContain("skinThemeSource");
    expect(main).not.toContain("waitsForSkinSync");
    expect(main).not.toContain("skinSyncFallback");
    const create = main.slice(main.indexOf("function createWindow()"), main.indexOf("ipcMain.handle(\"engine:open-terminal\""));
    expect(create).toContain("nativeTheme.themeSource = skinThemeSource(persistedSkin)");
    expect(create).not.toMatch(/if \(isKnownSkin\(persistedSkin\)\) \{\s*nativeTheme\.themeSource/);
    expect(create).toContain("setBackgroundColor");
    expect(create).toContain("win.show()");
    expect(create).toContain("backgroundColor: chrome.color");
    expect(create).not.toContain("5_000");
  });

  it("starts a first run on the matching Astra variant", () => {
    expect(systemSkin(false)).toBe("astra");
    expect(systemSkin(true)).toBe("astra-dark");
    expect(systemSkin(undefined)).toBe("astra-dark");
    expect(skinThemeSource(systemSkin(false))).toBe("light");
    expect(skinThemeSource(systemSkin(true))).toBe("dark");
    expect(skinChrome(systemSkin(false)).color).toBe("#f8f9fb");
    expect(skinChrome(systemSkin(true)).color).toBe("#0b0e19");
  });

  it("lets a saved skin win over the system setting at start", () => {
    const dir = scratch();
    expect(savedOrSystemSkin(dir, false)).toBe("astra");
    expect(savedOrSystemSkin(dir, true)).toBe("astra-dark");
    for (const id of ["ledger", "precision", "messenger", "precision-arcade", "precision-arcade-light"]) {
      writePersistedSkin(dir, id);
      expect(savedOrSystemSkin(dir, false)).toBe(id);
      expect(savedOrSystemSkin(dir, true)).toBe(id);
    }
  });

  it("falls back to the default skin for anything unknown, never throwing", () => {
    expect(DEFAULT_SKIN).toBe("ledger");
    expect(isKnownSkin("midnight")).toBe(true);
    expect(isKnownSkin("onyx")).toBe(true);
    expect(isKnownSkin("dracula")).toBe(true);
    expect(isKnownSkin("cobalt")).toBe(true);
    expect(isKnownSkin("event-horizon")).toBe(true);
    expect(isKnownSkin("does-not-exist")).toBe(false);
    expect(isKnownSkin(undefined)).toBe(false);
    expect(isKnownSkin(42)).toBe(false);
    expect(skinChrome("does-not-exist")).toEqual(SKIN_CHROME[DEFAULT_SKIN]);
    expect(skinChrome(null)).toEqual(SKIN_CHROME[DEFAULT_SKIN]);
  });

  it("locks caption chrome for onyx, dracula, and cobalt", () => {
    expect(SKIN_CHROME.onyx).toEqual({ color: "#000000", symbolColor: "#a8a6a3" });
    expect(SKIN_CHROME.dracula).toEqual({ color: "#282a36", symbolColor: "#a4abcc" });
    expect(SKIN_CHROME.cobalt).toEqual({ color: "#292a2b", symbolColor: "#bcaafe" });
  });

  it("locks caption chrome for the optional editor skins", () => {
    expect(SKIN_CHROME["vscode-dark"]).toEqual({ color: "#1e1e1e", symbolColor: "#a7a7a7" });
    expect(SKIN_CHROME["studio-gray"]).toEqual({ color: "#242424", symbolColor: "#b8b8b8" });
    expect(SKIN_CHROME["steel-gray"]).toEqual({ color: "#2b3038", symbolColor: "#b9c3d0" });
    expect(SKIN_CHROME.claude).toEqual({ color: "#171615", symbolColor: "#b8b0a6" });
  });

  it("locks caption chrome for the eleven added skins", () => {
    expect(SKIN_CHROME.precision).toEqual({ color: "#121316", symbolColor: "#a3a7b3" });
    expect(SKIN_CHROME.notebook).toEqual({ color: "#ffffff", symbolColor: "#686862" });
    expect(SKIN_CHROME.messenger).toEqual({ color: "#f8f9fb", symbolColor: "#606671" });
    expect(SKIN_CHROME.community).toEqual({ color: "#313338", symbolColor: "#b5bac1" });
    expect(SKIN_CHROME["community-light"]).toEqual({ color: "#ebedef", symbolColor: "#4e5058" });
    expect(SKIN_CHROME["code-review"]).toEqual({ color: "#ffffff", symbolColor: "#59636e" });
    expect(SKIN_CHROME.blueprint).toEqual({ color: "#eaf2fa", symbolColor: "#4f6680" });
    expect(SKIN_CHROME["blueprint-gray"]).toEqual({ color: "#3a414a", symbolColor: "#d8e0e8" });
    expect(SKIN_CHROME["blueprint-charcoal"]).toEqual({ color: "#1f252c", symbolColor: "#b7c4d0" });
    expect(SKIN_CHROME.instrument).toEqual({ color: "#15181c", symbolColor: "#a3acb7" });
    expect(SKIN_CHROME.matte).toEqual({ color: "#1c1b19", symbolColor: "#b3ab9f" });
    expect(SKIN_CHROME.carbon).toEqual({ color: "#0b0c0d", symbolColor: "#939da7" });
  });

  it("locks caption chrome for Pewter, Coal, and Folio", () => {
    expect(SKIN_CHROME.pewter).toEqual({ color: "#3a3d41", symbolColor: "#c9ced4" });
    expect(SKIN_CHROME["pewter-dusk"]).toEqual({ color: "#2a2c2f", symbolColor: "#c0c6cc" });
    expect(SKIN_CHROME["pewter-night"]).toEqual({ color: "#18191b", symbolColor: "#b1b7be" });
    expect(SKIN_CHROME.coal).toEqual({ color: "#121315", symbolColor: "#a8adb3" });
    expect(SKIN_CHROME.folio).toEqual({ color: "#232528", symbolColor: "#b5b8bd" });
    for (const id of ["pewter", "pewter-dusk", "pewter-night", "coal", "folio"]) {
      expect(extractOmbSkin(Buffer.from(`xxomb-skin\u0000\u0001${id}\u0000yy`))).toBe(id);
      expect(skinThemeSource(id)).toBe("dark");
    }
  });

  it("locks caption chrome for the Wink family", () => {
    expect(SKIN_CHROME.wink).toEqual({ color: "#0b0f1c", symbolColor: "#a8b0d0" });
    expect(SKIN_CHROME["wink-cyber"]).toEqual({ color: "#0b0f1c", symbolColor: "#a8b0d0" });
    expect(SKIN_CHROME["wink-violet"]).toEqual({ color: "#0b0f1c", symbolColor: "#a8b0d0" });
    expect(SKIN_CHROME["wink-black"]).toEqual({ color: "#000000", symbolColor: "#a4abc6" });
    expect(SKIN_CHROME["wink-day"]).toEqual({ color: "#eeebf7", symbolColor: "#545b7c" });
    for (const id of ["wink", "wink-cyber", "wink-violet", "wink-black", "wink-day"]) {
      expect(extractOmbSkin(Buffer.from(`xxomb-skin\u0000\u0001${id}\u0000yy`))).toBe(id);
    }
    expect(skinThemeSource("wink")).toBe("dark");
    expect(skinThemeSource("wink-cyber")).toBe("dark");
    expect(skinThemeSource("wink-violet")).toBe("dark");
    expect(skinThemeSource("wink-black")).toBe("dark");
    expect(skinThemeSource("wink-day")).toBe("light");
  });

  it("locks caption chrome for the Terminal palettes", () => {
    expect(SKIN_CHROME.terminal).toEqual({ color: "#0a0a0b", symbolColor: "#9195a0" });
    expect(SKIN_CHROME["terminal-dracula"]).toEqual({ color: "#282a36", symbolColor: "#a4abcc" });
    expect(SKIN_CHROME["terminal-ice"]).toEqual({ color: "#000000", symbolColor: "#8aa8b8" });
    expect(SKIN_CHROME["terminal-gray"]).toEqual({ color: "#22272e", symbolColor: "#b0bdca" });
    expect(SKIN_CHROME["paper-tape"]).toEqual({ color: "#f3eddc", symbolColor: "#5a5446" });
    for (const id of ["terminal", "terminal-dracula", "terminal-ice", "terminal-gray", "paper-tape"]) {
      expect(extractOmbSkin(Buffer.from(`xxomb-skin\u0000\u0001${id}\u0000yy`))).toBe(id);
    }
    expect(skinThemeSource("terminal")).toBe("dark");
    expect(skinThemeSource("terminal-dracula")).toBe("dark");
    expect(skinThemeSource("terminal-ice")).toBe("dark");
    expect(skinThemeSource("terminal-gray")).toBe("dark");
    expect(skinThemeSource("paper-tape")).toBe("light");
  });

  it("locks caption chrome for Logfile, Multiplexer and Modal", () => {
    expect(SKIN_CHROME.logfile).toEqual({ color: "#0e0f11", symbolColor: "#8a909a" });
    expect(SKIN_CHROME.multiplexer).toEqual({ color: "#0d1014", symbolColor: "#8f9aa8" });
    expect(SKIN_CHROME.modal).toEqual({ color: "#0b0c14", symbolColor: "#8d92b8" });
    for (const id of ["logfile", "multiplexer", "modal"]) {
      expect(extractOmbSkin(Buffer.from(`xxomb-skin\u0000\u0001${id}\u0000yy`))).toBe(id);
      expect(skinThemeSource(id)).toBe("dark");
    }
  });

  it("extracts onyx, dracula, and cobalt from the omb-skin marker", () => {
    expect(extractOmbSkin(Buffer.from("xxomb-skin\u0000\u0001onyx\u0000yy"))).toBe("onyx");
    expect(extractOmbSkin(Buffer.from("xxomb-skin\u0000\u0001dracula\u0000yy"))).toBe("dracula");
    expect(extractOmbSkin(Buffer.from("xxomb-skin\u0000\u0001cobalt\u0000yy"))).toBe("cobalt");
  });

  it("returns null when the omb-skin marker is missing or the buffer is empty", () => {
    expect(extractOmbSkin(Buffer.from("no marker here"))).toBe(null);
    expect(extractOmbSkin(Buffer.alloc(0))).toBe(null);
    expect(extractOmbSkin(Buffer.from("xxomb-skin\u0000\u0001future-skin\u0000yy"))).toBe(null);
  });

  it("maps light skins to nativeTheme light and the rest dark", () => {
    expect(skinThemeSource("ledger")).toBe("light");
    expect(skinThemeSource("atelier")).toBe("light");
    expect(skinThemeSource("lagoon")).toBe("light");
    expect(skinThemeSource("midnight")).toBe("dark");
    expect(skinThemeSource("foundry")).toBe("dark");
    expect(skinThemeSource("catppuccin-frappe")).toBe("dark");
    expect(skinThemeSource("tokyo-night")).toBe("dark");
    expect(skinThemeSource("vesper")).toBe("dark");
    expect(skinThemeSource("onyx")).toBe("dark");
    expect(skinThemeSource("dracula")).toBe("dark");
    expect(skinThemeSource("cobalt")).toBe("dark");
    expect(skinThemeSource("neon-grid")).toBe("dark");
    for (const id of ["samurai-ink", "night-rain", "warp", "glass-waves", "event-horizon"]) expect(skinThemeSource(id)).toBe("dark");
    expect(skinThemeSource("gruvbox")).toBe("dark");
    expect(skinThemeSource("precision")).toBe("dark");
    expect(skinThemeSource("community")).toBe("dark");
    expect(skinThemeSource("community-light")).toBe("light");
    expect(skinThemeSource("notebook")).toBe("light");
    expect(skinThemeSource("messenger")).toBe("light");
    expect(skinThemeSource("code-review")).toBe("light");
    expect(skinThemeSource("blueprint")).toBe("light");
    expect(skinThemeSource("blueprint-gray")).toBe("dark");
    expect(skinThemeSource("blueprint-charcoal")).toBe("dark");
    expect(skinThemeSource("carbon")).toBe("dark");
  });

  it("maps a missing persisted skin to Ledger light nativeTheme", () => {
    expect(skinThemeSource(null)).toBe("light");
    expect(skinThemeSource(undefined)).toBe("light");
    expect(skinThemeSource("not-a-skin")).toBe("light");
    expect(skinThemeSource(DEFAULT_SKIN)).toBe("light");
  });

  it("persists Astra separately with Messenger's light window colors", () => {
    const dir = scratch();
    writePersistedSkin(dir, "astra");
    expect(readPersistedSkin(dir)).toBe("astra");
    expect(extractOmbSkin(Buffer.from("omb-skin\u0000\u0001astra\u0000"))).toBe("astra");
    expect(skinThemeSource("astra")).toBe("light");
    expect(skinChrome("astra")).toEqual(skinChrome("messenger"));
  });

  it("recovers Astra Dark from browser storage when the preference file is gone", () => {
    expect(extractOmbSkin(Buffer.from("omb-skin\u0000\u0001astra-dark\u0000"))).toBe("astra-dark");
    expect(skinThemeSource("astra-dark")).toBe("dark");
  });

  it("round-trips a known skin through the userData preference file", () => {
    const dir = scratch();
    expect(readPersistedSkin(dir)).toBe(null);
    writePersistedSkin(dir, "ledger");
    expect(readPersistedSkin(dir)).toBe("ledger");
    expect(JSON.parse(readFileSync(join(dir, "skin-preference.json"), "utf8"))).toEqual({
      skin: "ledger",
    });
    writePersistedSkin(dir, "not-a-skin");
    expect(readPersistedSkin(dir)).toBe("ledger");
  });

  it("keeps the face list the renderer showed beside its skin, for that skin only", () => {
    const dir = scratch();
    writePersistedSkin(dir, "github-dimmed", '"Geist", Inter, -apple-system, "Segoe UI", "Malgun Gothic", sans-serif');
    expect(readPersistedSkin(dir)).toBe("github-dimmed");
    expect(readPersistedFont(dir, "github-dimmed")).toBe("'Geist', Inter, -apple-system, 'Segoe UI', 'Malgun Gothic', sans-serif");
    expect(readPersistedFont(dir, "ledger")).toBe(null);
    writePersistedSkin(dir, "ledger", "Geist;}</style><script>alert(1)</script>");
    expect(readPersistedSkin(dir)).toBe("ledger");
    expect(readPersistedFont(dir, "ledger")).toBe(null);
  });

  it("references each bundled skin face by a shared URL", async () => {
    const faces = [...css.matchAll(/@font-face\s*\{[^}]*font-family:\s*"([^"]+)"[^}]*url\("\/fonts\/([^"]+)"\)/g)]
      .filter(([, family]) => family !== "Symbols Nerd Font Mono");
    expect(faces.length).toBeGreaterThan(8);
    const fonts = join(here, "../public/fonts");
    let handle;
    serveNativeFonts({
      isProtocolHandled: () => Boolean(handle),
      handle(scheme, handler) {
        expect(scheme).toBe(NATIVE_FONT_SCHEME);
        handle = handler;
      },
    }, fonts);
    for (const [, family, file] of faces) {
      const url = `${NATIVE_FONT_SCHEME}://bundle/${file}`;
      const look = nativePageLook("ledger", `'${family}', 'Segoe UI', sans-serif`);
      expect(look.style).toContain(`@font-face{font-family:'${family}';src:url(${url})`);
      const response = await handle({ url, method: "GET" });
      expect(response.headers.get("content-type")).toBe(file.endsWith(".ttf") ? "font/ttf" : "font/woff2");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(readFileSync(join(fonts, file)).equals(Buffer.from(await response.arrayBuffer()))).toBe(true);
    }
    expect(nativePageLook("ledger", "'Segoe UI', sans-serif").style).not.toContain("@font-face");
    expect((await handle({ url: `${NATIVE_FONT_SCHEME}://bundle/README.md`, method: "GET" })).status).toBe(404);
  });

  it("gives both paste-link messages at least 4.5:1 contrast on every native ground", () => {
    function luminance(hex) {
      const [r, g, b] = hex.slice(1).match(/../g).map((channel) => {
        const value = Number.parseInt(channel, 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const results = [];
    for (const [skin, { color, symbolColor }] of Object.entries(SKIN_CHROME)) {
      const danger = cssToken(skin, "--color-danger") ?? "";
      const look = nativePageLook(skin, "sans-serif", danger);
      const html = decodeURIComponent(deviceLinkPage({ host: "home.ts.net", look }));
      const alert = html.match(/role="alert"[^>]*color:(#[\da-f]{6})/i)?.[1];
      const placeholder = html.match(/input::placeholder\{color:(#[\da-f]{6});opacity:1\}/i)?.[1];
      const ground = luminance(color);
      const ratio = (ink) => {
        const light = luminance(ink);
        return (Math.max(ground, light) + 0.05) / (Math.min(ground, light) + 0.05);
      };
      if (alert !== (danger && ratio(danger) >= 4.5 ? danger : symbolColor) || ratio(alert) < 4.5) results.push(`${skin} alert`);
      if (placeholder !== symbolColor || ratio(placeholder) < 4.5) results.push(`${skin} placeholder`);
    }
    expect(results).toEqual([]);
  });

  it("paints every page main draws from nativeLook, not a stack of its own", () => {
    const main = readFileSync(join(here, "main.mjs"), "utf8");
    expect(main.match(/uiFontStack\(\)/g)).toEqual(["uiFontStack()"]);
    expect(main).not.toMatch(/system-ui|#070707/);
    for (const page of ["function buildErrorPage", "function connectingPageHref", "function openDeviceWindow"]) {
      const start = main.indexOf(page);
      expect(main.slice(start).split(/\r?\n\}\r?\n/)[0]).toMatch(/\bnativeLook\(/);
    }
  });

  it("reads omb-skin out of Chromium localStorage logs when no preference file exists", () => {
    const dir = scratch();
    const level = join(dir, "Local Storage", "leveldb");
    mkdirSync(level, { recursive: true });
    writeFileSync(join(level, "000003.log"), Buffer.from("xxomb-skin\u0000\u0001ledger\u0000yy"));
    expect(readPersistedSkin(dir)).toBe("ledger");
  });

  it("reads a hyphenated skin id at the 17-character buffer limit from localStorage logs", () => {
    const dir = scratch();
    const level = join(dir, "Local Storage", "leveldb");
    mkdirSync(level, { recursive: true });
    writeFileSync(join(level, "000003.log"), Buffer.from("xxomb-skin\u0000\u0001catppuccin-frappe\u0000yy"));
    expect(readPersistedSkin(dir)).toBe("catppuccin-frappe");
  });

  it("does not treat a longer hyphenated value as a known skin", () => {
    const dir = scratch();
    const level = join(dir, "Local Storage", "leveldb");
    mkdirSync(level, { recursive: true });
    writeFileSync(join(level, "000003.log"), Buffer.from("xxomb-skin\u0000\u0001catppuccin-frappe-extra\u0000yy"));
    expect(readPersistedSkin(dir)).toBe(null);
  });

  it("prefers the preference file over a stale localStorage log", () => {
    const dir = scratch();
    const level = join(dir, "Local Storage", "leveldb");
    mkdirSync(level, { recursive: true });
    writeFileSync(join(level, "000003.log"), Buffer.from("omb-skin\u0000\u0001ledger"));
    writePersistedSkin(dir, "atelier");
    expect(readPersistedSkin(dir)).toBe("atelier");
  });

  it("migrates a stored Catppuccin Mocha preference to Catppuccin Frappe", () => {
    const dir = scratch();
    writeFileSync(join(dir, "skin-preference.json"), JSON.stringify({ skin: "catppuccin-mocha" }), "utf8");
    expect(readPersistedSkin(dir)).toBe("catppuccin-frappe");
  });

  it("migrates a Catppuccin Mocha localStorage log to Catppuccin Frappe", () => {
    const dir = scratch();
    const level = join(dir, "Local Storage", "leveldb");
    mkdirSync(level, { recursive: true });
    writeFileSync(join(level, "000003.log"), Buffer.from("xxomb-skin\u0000\u0001catppuccin-mocha\u0000yy"));
    expect(readPersistedSkin(dir)).toBe("catppuccin-frappe");
  });

  it("resolves catppuccin-mocha to catppuccin-frappe chrome and dark theme", () => {
    expect(skinChrome("catppuccin-mocha")).toEqual(SKIN_CHROME["catppuccin-frappe"]);
    expect(skinThemeSource("catppuccin-mocha")).toBe("dark");
  });

  it("migrates a stored Moss preference to Merlot", () => {
    const dir = scratch();
    writeFileSync(join(dir, "skin-preference.json"), JSON.stringify({ skin: "moss" }), "utf8");
    expect(readPersistedSkin(dir)).toBe("merlot");
    expect(skinChrome("moss")).toEqual(SKIN_CHROME.merlot);
  });

  it("opens a stored Circuit on Astra Dark, from the preference file or the localStorage log", () => {
    const dir = scratch();
    const level = join(dir, "Local Storage", "leveldb");
    mkdirSync(level, { recursive: true });
    writeFileSync(join(level, "000003.log"), Buffer.from("omb-skin\u0000\u0001circuit\u0000"));
    expect(readPersistedSkin(dir)).toBe("astra-dark");
    writeFileSync(join(dir, "skin-preference.json"), JSON.stringify({ skin: "circuit" }), "utf8");
    expect(readPersistedSkin(dir)).toBe("astra-dark");
    expect(skinChrome("circuit")).toEqual(SKIN_CHROME["astra-dark"]);
    expect(skinThemeSource("circuit")).toBe("dark");
  });
});
