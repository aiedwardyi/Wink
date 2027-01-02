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
  import { StoreProvider, useStore } from "/src/state/store.tsx";
  import { ChatView } from "/src/components/ChatView.tsx";
  import { applySkin } from "/src/lib/skins.ts";
  import "/src/styles.css";

  applySkin("astra-dark");
  let source, seq = 0;
  const emit = data => source.onmessage({ data: JSON.stringify(data), lastEventId: "s:" + ++seq });
  window.EventSource = class {
    constructor() {
      source = this;
      queueMicrotask(() => {
        this.onopen?.();
        emit({ kind: "hello", resumed: false, cursor: "s:1" });
      });
    }
    close() {}
  };
  const runtime = event => emit({ kind: "runtime", event: { threadId: "garden", turnId: "spring", ...event } });
  window.writeLine = () => runtime({ type: "content.delta", streamKind: "assistant_text", delta: " More details for the next morning in the garden." });
  const messages = Array.from({ length: 39 }, (_, i) => ({
    id: "m" + i, parentId: i ? "m" + (i - 1) : null, at: Date.now() - (40 - i) * 1000, role: i % 2 ? "bot" : "user",
    kind: "text", text: "Line " + i,
  }));
  const bot = { id: "b", threadId: "garden", name: "Basil", color: "blue",
    modelSelection: { instanceId: "inst", model: "m" }, messages, activeLeafId: "m38", busy: true };
  window.fetch = async url => String(url).startsWith("/api/bots?messages=")
    ? Response.json({ bots: [bot], groups: [], cursor: "s:1", computerControl: {} }) : new Promise(() => {});
  function Chat() {
    const { state } = useStore();
    return state.bots[0] ? h(ChatView, { bot: state.bots[0] }) : null;
  }
  window.begin = () => { runtime({ type: "turn.started" }); window.writeLine(); };
  createRoot(document.getElementById("root")).render(h(StoreProvider, null, h(Chat)));
`;

it.skipIf(!existsSync(playwright))("keeps the line in place when I lift after a small pull while the bot writes on a phone", async () => {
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
  const line = page.getByText("Line 36", { exact: true }).first();
  await line.waitFor({ timeout: 15000 });
  await page.evaluate(() => (window as any).begin());
  await page.getByText(/More details/).first().waitFor({ timeout: 5000 });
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
  const touch = (type: string, y?: number) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: y === undefined ? [] : [{ x: 150, y }],
  });
  const start = await settle();
  await touch("touchStart", 368);
  for (const y of [372, 376, 380, 383, 387, 391]) {
    await touch("touchMove", y);
    if (y === 376 || y === 387) await page.evaluate(() => (window as any).writeLine());
  }
  await page.waitForFunction(() => (document.querySelector("[data-orbit-transcript]")?.textContent?.match(/garden\./g)?.length ?? 0) >= 3, null, { timeout: 5000 });
  const held = await settle();
  await touch("touchEnd");
  const lifted = await settle();
  expect(held - start).toBeGreaterThan(2);
  expect(held - lifted).toBeLessThanOrEqual(2);
}, 60_000);
