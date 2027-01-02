import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { createServer } from "vite";
import { expect, it, onTestFinished } from "vitest";

import { freePortBlock } from "../../server/testing/ports";
import { testHome } from "../../server/testing/test-home";

const playwright = process.env.PLAYWRIGHT ?? join(dirname(process.execPath), "node_modules", "playwright");
const chat = `
  import { createElement as h } from "react";
  import { createRoot } from "react-dom/client";
  import { StoreProvider } from "/src/state/store.tsx";
  import { ChatView } from "/src/components/ChatView.tsx";
  import { applySkin } from "/src/lib/skins.ts";
  import "/src/styles.css";

  applySkin("astra-dark");
  window.EventSource = class { close() {} };
  window.fetch = () => new Promise(() => {});
  const messages = Array.from({ length: 40 }, (_, i) => ({
    id: "m" + i, parentId: i ? "m" + (i - 1) : null, at: i + 1, role: i % 2 ? "bot" : "user",
    kind: "text", text: "Line " + i + (i % 2 ? " The apple trees are ready.".repeat(5) : ""),
  }));
  const bot = { id: "b", threadId: "garden", name: "Basil", color: "blue",
    modelSelection: { instanceId: "inst", model: "m" }, messages, activeLeafId: "m39" };
  createRoot(document.getElementById("root")).render(h(StoreProvider, null, h(ChatView, { bot })));
`;

it.skipIf(!existsSync(playwright))("keeps the same line under the finger without jumping back when scrolling down to the end on a phone", async () => {
  const port = await freePortBlock([0]);
  const vite = await createServer({
    configFile: false, cacheDir: join(testHome(), "vite"), logLevel: "silent",
    optimizeDeps: { entries: ["src/components/ChatView.tsx", "src/main.tsx"] },
    plugins: [tailwindcss()], resolve: { alias: { "@": resolve("src") } },
    server: { port, strictPort: true, host: "127.0.0.1", hmr: false, watch: null },
  });
  onTestFinished(() => vite.close());
  await vite.listen();
  const { chromium } = createRequire(import.meta.url)(playwright);
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu", "--mute-audio"] });
  onTestFinished(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    userAgent: "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/139.0.0.0 Mobile Safari/537.36",
  });
  page.on("pageerror", (e: Error) => console.error(e.message));
  page.on("requestfailed", (r: any) => console.error(r.url(), r.failure()));
  const html = await vite.transformIndexHtml("/", `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <div id="root"></div><script type="module">${chat}</script>`);
  const url = "http://127.0.0.1:" + port + "/";
  await page.route(url, (route: any) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(url);
  const line = page.locator('[data-mid="m37"] p').first();
  await line.waitFor({ timeout: 15000 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const settle = () => line.evaluate(async (el: HTMLElement) => {
    await document.fonts.ready;
    let last = NaN;
    for (let same = 0; same < 8;) {
      await new Promise(requestAnimationFrame);
      const top = el.getBoundingClientRect().top;
      same = top === last ? same + 1 : 0;
      last = top;
    }
    return last;
  });
  const drag = async (step: number, count: number) => {
    const touch = (type: string, y?: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 165, y }] });
    await touch("touchStart", 380);
    for (let i = 1; i <= count; i++) await touch("touchMove", 380 + step * i);
    await settle();
    await touch("touchEnd");
    return settle();
  };
  const end = await settle();
  const up = await drag(5, 12);
  expect(up - end).toBeGreaterThan(20);
  const samples = await line.evaluateHandle((el: HTMLElement) => {
    const positions: number[] = [];
    let frame: number;
    // read once the picture is drawn: the chat evens out a strip above it only just before
    const drawn = new MessageChannel();
    drawn.port1.onmessage = () => positions.push(el.getBoundingClientRect().top);
    const sample = () => {
      drawn.port2.postMessage(0);
      frame = requestAnimationFrame(sample);
    };
    sample();
    return () => { cancelAnimationFrame(frame); return positions; };
  });
  await drag(-4, 19);
  const tops: number[] = await samples.evaluate((stop: () => number[]) => stop());
  expect(Math.max(...tops.map((top, i) => top - (tops[i - 1] ?? top)))).toBeLessThanOrEqual(2);
  expect(Math.abs(tops.at(-1)! - end)).toBeLessThanOrEqual(2);
}, 60_000);
