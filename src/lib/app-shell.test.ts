import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { inflateSync } from "node:zlib";
import { Window } from "happy-dom";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

import { SKIN_IDS, systemSkin } from "./skins";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const html = readFileSync(join(root, "index.html"), "utf8");
const css = readFileSync(join(root, "src/styles.css"), "utf8").replace(
  '@import "./skins/fresh-dark.css";',
  () => readFileSync(join(root, "src/skins/fresh-dark.css"), "utf8"),
);

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decodes an 8-bit truecolor(+alpha) PNG into a flat RGB pixel grid, undoing
// the per-scanline filter (PNG spec 9.2/9.3). No dependency: node:zlib covers
// the compression, this covers the (unrelated) predictive filtering.
function decodePngRgb(path: string): { width: number; height: number; pixelAt: (x: number, y: number) => string } {
  const buf = readFileSync(path);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data.readUInt8(8);
      colorType = data.readUInt8(9);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth} in ${path}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : null;
  if (channels === null) throw new Error(`unsupported PNG color type ${colorType} in ${path}`);
  const filtered = inflateSync(Buffer.concat(idatChunks));
  const rowBytes = width * channels;
  const recon = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filterType = filtered[y * (rowBytes + 1)];
    const rowIn = y * (rowBytes + 1) + 1;
    const rowOut = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const filt = filtered[rowIn + x];
      const a = x >= channels ? recon[rowOut + x - channels] : 0;
      const b = y > 0 ? recon[rowOut - rowBytes + x] : 0;
      const c = x >= channels && y > 0 ? recon[rowOut - rowBytes + x - channels] : 0;
      let value: number;
      switch (filterType) {
        case 0:
          value = filt;
          break;
        case 1:
          value = filt + a;
          break;
        case 2:
          value = filt + b;
          break;
        case 3:
          value = filt + Math.floor((a + b) / 2);
          break;
        case 4:
          value = filt + paethPredictor(a, b, c);
          break;
        default:
          throw new Error(`unsupported PNG filter type ${filterType} in ${path}`);
      }
      recon[rowOut + x] = value & 0xff;
    }
  }
  return {
    width,
    height,
    pixelAt: (x, y) => {
      const i = y * rowBytes + x * channels;
      const [r, g, b] = recon.subarray(i, i + 3);
      return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
    },
  };
}

describe("home-screen app shell", () => {
  it("links a valid standalone manifest whose icons exist", () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.json" />');
    const manifest = JSON.parse(readFileSync(join(root, "public/manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "Wink", start_url: "/", display: "standalone" });
    expect(manifest.icons.map((icon: { sizes: string }) => icon.sizes)).toEqual(["192x192", "512x512", "512x512"]);
    expect(manifest.icons.some((icon: { purpose?: string }) => icon.purpose === "maskable")).toBe(true);
    for (const icon of manifest.icons) expect(existsSync(join(root, "public", icon.src.split("?")[0]))).toBe(true);
  });

  it("blends the maskable icon's edge into the phone splash background, keeping art inside the safe zone", () => {
    const manifest = JSON.parse(readFileSync(join(root, "public/manifest.json"), "utf8"));
    const maskable = manifest.icons.find((icon: { purpose?: string }) => icon.purpose === "maskable");
    const png = decodePngRgb(join(root, "public", maskable.src.split("?")[0]));
    const bg = manifest.background_color.toLowerCase();
    expect(png.pixelAt(0, 0)).toBe(bg);

    // Android's maskable safe zone is the center circle of 80% diameter (radius 205px
    // of a 512px icon); art outside it can be clipped by the OS mask, so every corner
    // and every point on that circle's diagonals must still be plain background.
    const cx = png.width / 2;
    const cy = png.height / 2;
    const r = 0.4 * png.width;
    const points = [
      [60, 60],
      [png.width - 60, 60],
      [60, png.height - 60],
      [png.width - 60, png.height - 60],
      [cx - r / Math.SQRT2, cy - r / Math.SQRT2],
      [cx + r / Math.SQRT2, cy - r / Math.SQRT2],
      [cx - r / Math.SQRT2, cy + r / Math.SQRT2],
      [cx + r / Math.SQRT2, cy + r / Math.SQRT2],
    ];
    for (const [x, y] of points) {
      expect(png.pixelAt(Math.round(x), Math.round(y)), `(${x}, ${y})`).toBe(bg);
    }
  });

  it("sets the saved or system skin before the app bundle loads", async () => {
    const script = html.split("</head>")[0].match(/<script>([\s\S]*?)<\/script>/)![1];
    const browser = new Window({ settings: { disableCSSFileLoading: true } });
    const { document } = browser;
    document.head.innerHTML = html.match(/<meta name="theme-color"[^>]*>/)![0];
    const bar = document.head.querySelector("meta")!;
    const firstSkin = (light: boolean, saved: string | null | undefined) => {
      delete document.documentElement.dataset.skin;
      bar.content = "saved";
      runInNewContext(script, {
        document,
        localStorage: saved === undefined ? undefined : { getItem: (key: string) => key === "omb-skin" ? saved : null },
        matchMedia: (q: string) => ({ matches: light && q === "(prefers-color-scheme: light)" }),
      });
      return document.documentElement.dataset.skin;
    };
    // The page, the app and the window each pick the first theme on their own; they must agree, colour included.
    const desktop = createRequire(import.meta.url)("../../electron/skin-overlay.cjs");
    for (const light of [true, false]) {
      vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: light && q === "(prefers-color-scheme: light)" }) });
      const first = systemSkin();
      vi.unstubAllGlobals();
      expect(first).toBe(light ? "astra" : "astra-dark");
      expect(desktop.systemSkin(!light)).toBe(first);
      for (const saved of [null, undefined]) {
        expect(firstSkin(light, saved)).toBe(first);
        expect(bar.content).toBe(desktop.skinChrome(first).color);
      }
    }
    for (const id of SKIN_IDS) {
      expect(firstSkin(true, id), id).toBe(id);
      expect(bar.content, id).toBe("saved");
    }
    for (const light of [true, false]) {
      expect(firstSkin(light, "circuit")).toBe("astra-dark");
      expect(bar.content).toBe(desktop.skinChrome("astra-dark").color);
    }
    await browser.close();
  });

  it("preloads the webfont of every skin whose effective UI font stack starts with one", async () => {
    const bundled = new Map(
      [...css.matchAll(/@font-face \{\s*font-family: "([^"]+)";\s*src: url\("\/fonts\/([^"]+)-Variable\.woff2"\)/g)].map((m) => [m[1], m[2]]),
    );
    const browser = new Window({ settings: { disableCSSFileLoading: true } });
    const { document } = browser;
    const page = document.documentElement;
    page.lang = "en";
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);

    const expected: Record<string, string> = {};
    for (const skin of SKIN_IDS) {
      page.dataset.skin = skin;
      const stack = browser.getComputedStyle(page).getPropertyValue("--font-sans");
      const first = stack.split(",")[0].trim().replace(/^(['"])(.*)\1$/, "$2");
      const file = bundled.get(first);
      if (file) expected[skin] = file;
    }
    await browser.close();

    const preloads = JSON.parse(`{${html.match(/var font = \{([^}]*)\}/)![1].replace(/(\w+):/g, '"$1":')}}`);
    expect(preloads).toEqual(expected);
    for (const file of Object.values(preloads)) expect(existsSync(join(root, `public/fonts/${file}-Variable.woff2`))).toBe(true);
  });

  it("opts out of browser page translation, which rewrites text under React and blanks the app", () => {
    expect(html).toContain('<html lang="en" translate="no">');
    expect(html).toContain('<meta name="google" content="notranslate" />');
  });

  it("shrinks the page above a phone keyboard, so a Reply's quote and box stay in view", () => {
    // Chromium's default only shrinks the visual viewport and leaves a box focused from a menu tap under the keyboard.
    expect(html.match(/<meta name="viewport" content="([^"]*)"/)?.[1].split(/,\s*/)).toContain("interactive-widget=resizes-content");
  });

  it("clips the app shell so focus into the closed phone drawer cannot scroll it sideways", () => {
    const shell = css.match(/html,\r?\nbody,\r?\n#root \{([^}]*)\}/)?.[1] ?? "";
    expect(shell).toMatch(/overflow: clip;/);
  });

  it("styles scrollbars only off touch screens, so phones keep their own thin ones", () => {
    const touchless = css.match(/@media not all and \(pointer: coarse\) \{\r?\n([\s\S]*?)\r?\n\}/)?.[1] ?? "";
    expect(touchless).toContain("::-webkit-scrollbar {");
    expect(css.replace(touchless, "")).not.toContain("::-webkit-scrollbar");
  });
});
