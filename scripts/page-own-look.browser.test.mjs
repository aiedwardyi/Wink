// Verifies a custom-designed site page keeps full-bleed layout across side tab, Open Outside and Save, while plain kit pages keep their frame.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openLocalFile, saveLocalFile } from "../electron/open-file.mjs";
import { serveLinkedFile } from "../server/linked-files.ts";
import { withPageKit } from "../server/page-kit.ts";

const HERO_SVG = encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1320 540" preserveAspectRatio="xMidYMid slice">'
  + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e3a5f"/><stop offset="55%" stop-color="#2c5364"/><stop offset="100%" stop-color="#c97b3d"/></linearGradient></defs>'
  + '<rect width="1320" height="540" fill="url(#g)"/>'
  + '<circle cx="980" cy="170" r="110" fill="#fde68a" opacity=".28"/>'
  + '<path d="M0 410 Q330 290 680 370 T1320 310 L1320 540 L0 540 Z" fill="#0f172a" opacity=".65"/>'
  + '<text x="72" y="250" fill="#fff" font-family="Segoe UI,system-ui,sans-serif" font-size="60" font-weight="700">Northwind Studio</text>'
  + '<text x="72" y="302" fill="#e2e8f0" font-family="Segoe UI,system-ui,sans-serif" font-size="24">Edge-to-edge architecture showcase</text>'
  + "</svg>",
);

const SITE_PAGE = `<!doctype html>
<html class="wink">
<head>
<meta charset="utf-8">
<title>Northwind Studio</title>
<style>
body { margin: 0; font-family: "Segoe UI", system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
@media (prefers-color-scheme: light) {
  body { background: #ffffff; color: #0f172a; }
  .topbar { background: rgb(255 255 255 / .9); color: #0f172a; border-bottom-color: rgb(15 23 42 / .12); }
}
.topbar { position: fixed; top: 0; left: 0; right: 0; height: 64px; display: flex; align-items: center; justify-content: space-between; padding: 0 40px; background: rgb(15 23 42 / .85); border-bottom: 1px solid rgb(255 255 255 / .12); z-index: 10; }
.hero { display: block; width: 100%; height: 540px; object-fit: cover; }
.content { max-width: 1120px; margin: 48px auto; padding: 0 32px; }
</style>
</head>
<body>
<header class="topbar" data-bar><strong>NORTHWIND</strong><nav>Work · Studio · Contact</nav></header>
<img class="hero" data-hero src="data:image/svg+xml,${HERO_SVG}" alt="Hero banner">
<section class="content"><h2>Featured Work</h2><p>Designed to span the full viewport.</p></section>
</body>
</html>`;

const UNIVERSAL_RESET_SITE = SITE_PAGE.replace(
  "body { margin: 0;",
  "* { margin: 0; padding: 0; box-sizing: border-box; }\nbody {",
);

const EXTERNAL_CSS_SITE = `<!doctype html>
<html class="wink">
<head>
<meta charset="utf-8">
<title>External CSS Site</title>
<link rel="stylesheet" href="site.css">
</head>
<body>
<header class="topbar" data-bar><strong>NORTHWIND</strong></header>
<img class="hero" data-hero src="data:image/svg+xml,${HERO_SVG}" alt="Hero banner">
</body>
</html>`;

const EXTERNAL_CSS = `
body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
.topbar { position: fixed; top: 0; left: 0; right: 0; height: 64px; }
.hero { display: block; width: 100%; height: 540px; object-fit: cover; }
`;

async function serveFolder(files) {
  const root = mkdtempSync(join(tmpdir(), "wink-own-look-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  const links = Object.keys(files).filter((name) => name.endsWith(".html")).map((name) => `[${name}](${join(root, name)})`);
  const server = createServer((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: { from: "app" }, threadId: "t1", deviceId: "home",
    messages: () => [{ id: "m1", text: links.join(" ") }],
    writerDeviceId: () => null, rootsFor: () => [root],
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const open = (name, query = "") => fetch(`${baseUrl}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, name))}`)
    .then((res) => (query ? fetch(`${res.url}?${query}`) : res));
  return { root, open, close: () => new Promise((resolve) => server.close(() => { rmSync(root, { recursive: true, force: true }); resolve(); })) };
}

describe.skipIf(!process.env.PLAYWRIGHT)("site page own look in Wink", () => {
  let browser;
  let page;

  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
  }, 60_000);

  afterAll(() => browser?.close());

  const heroBox = async () => page.evaluate(() => {
    const pick = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width) };
    };
    return { hero: pick("[data-hero]"), bar: pick("[data-bar]") };
  });

  it.each(["dark", "light"])("lays out the site page full bleed via withPageKit (%s)", async (scheme) => {
    await page.emulateMedia({ colorScheme: scheme });
    const themed = withPageKit(Buffer.from(SITE_PAGE), new URLSearchParams({ scheme }));
    expect(themed).not.toBeNull();
    await page.setContent(themed.toString("utf8"));
    expect(await heroBox()).toEqual({
      hero: { left: 0, top: 0, width: 1320 },
      bar: { left: 0, top: 0, width: 1320 },
    });
  });

  it.each(["dark", "light"])("keeps a universal-reset site page full bleed (%s)", async (scheme) => {
    await page.emulateMedia({ colorScheme: scheme });
    const themed = withPageKit(Buffer.from(UNIVERSAL_RESET_SITE), new URLSearchParams({ scheme }));
    expect(themed).not.toBeNull();
    await page.setContent(themed.toString("utf8"));
    expect(await heroBox()).toEqual({
      hero: { left: 0, top: 0, width: 1320 },
      bar: { left: 0, top: 0, width: 1320 },
    });
  });

  it.each(["dark", "light"])("stays full bleed in side tab, Open Outside and saved file (%s)", async (scheme) => {
    await page.emulateMedia({ colorScheme: scheme });
    const site = await serveFolder({ "demo.html": SITE_PAGE });
    const out = mkdtempSync(join(tmpdir(), "wink-own-out-"));
    try {
      const res = await site.open("demo.html", `scheme=${scheme}`);
      expect(res.headers.get("x-page-kit")).toBe("1");
      const copy = new Uint8Array(await res.arrayBuffer());

      // 1. Side tab
      await page.goto(res.url);
      expect(await heroBox()).toEqual({ hero: { left: 0, top: 0, width: 1320 }, bar: { left: 0, top: 0, width: 1320 } });

      // 2. Open Outside
      let opened = "";
      await openLocalFile(join(site.root, "demo.html"), {
        shell: { openPath: async (p) => { opened = p; return ""; } },
        copy,
        tmp: out,
      });
      await page.goto(pathToFileURL(opened).href);
      expect(await heroBox()).toEqual({ hero: { left: 0, top: 0, width: 1320 }, bar: { left: 0, top: 0, width: 1320 } });

      // 3. Saved file
      const saved = join(out, "saved-demo.html");
      await saveLocalFile(join(site.root, "demo.html"), {
        dialog: { showSaveDialog: async () => ({ canceled: false, filePath: saved }) },
        downloads: out,
        copy,
      });
      expect(readFileSync(saved, "utf8")).toContain("<style data-wink-kit>");
      await page.goto(pathToFileURL(saved).href);
      expect(await heroBox()).toEqual({ hero: { left: 0, top: 0, width: 1320 }, bar: { left: 0, top: 0, width: 1320 } });
    } finally {
      rmSync(out, { recursive: true, force: true });
      await site.close();
    }
  });

  it("keeps a sibling-stylesheet site page full bleed through serveLinkedFile", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    const site = await serveFolder({ "index.html": EXTERNAL_CSS_SITE, "site.css": EXTERNAL_CSS });
    try {
      const res = await site.open("index.html", "scheme=dark");
      expect(res.headers.get("x-page-kit")).toBe("1");
      await page.goto(res.url);
      expect(await heroBox()).toEqual({ hero: { left: 0, top: 0, width: 1320 }, bar: { left: 0, top: 0, width: 1320 } });
    } finally {
      await site.close();
    }
  });
});
