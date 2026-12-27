import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { onTestFinished } from "vitest";

export const PLAYWRIGHT = process.env.PLAYWRIGHT;

/** A tab that shows `html` under the app's own styles and fonts. */
export async function paint(html: string, { skin = "samurai-ink", ...options }: { skin?: string; viewport?: { width: number; height: number }; reducedMotion?: "reduce" } = {}) {
  const require = createRequire(import.meta.url);
  const { compile } = await import("tailwindcss");
  const sheet = (path: string) => ({ path, base: dirname(path), content: readFileSync(path, "utf8") });
  const compiler = await compile(["styles.css", "components/VerifyWatch.css", "components/ShowPane.css", "components/PaneTray.css"].map((css) => `@import "./src/${css}";`).join("\n"), {
    base: process.cwd(),
    loadStylesheet: async (id, base) => sheet(id === "tailwindcss" ? resolve(dirname(require.resolve("tailwindcss")), "../index.css") : resolve(base, id)),
  });
  const css = compiler.build([...html.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) => names!.split(" ")));
  const { chromium } = require(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  onTestFinished(() => browser.close());
  const tab = await browser.newPage(options);
  // The app's fonts load from /fonts, so the names measure as they do in the app.
  await tab.route("http://wink.test/**", (route: { request(): { url(): string }; fulfill(response: { contentType?: string; body?: string; path?: string }): Promise<void> }) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill(path === "/" ? { contentType: "text/html; charset=utf-8", body: `<html data-skin="${skin}"><meta name="viewport" content="width=device-width"><style>${css}</style><body style="margin: 0">${html}</body></html>` } : { path: `public${path}` });
  });
  return tab;
}
