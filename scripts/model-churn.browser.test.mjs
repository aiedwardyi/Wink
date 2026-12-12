import { createRequire } from "node:module";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { it, expect } from "vitest";
import { createServer } from "vite";

// Use the real Switch button and picker with a busy bot. Measure click to
// DOM commit and click to dispatch in the renderer, excluding RPC latency.
const entry = `
  import React, { createRef } from "react";
  import { createRoot } from "react-dom/client";
  import { ModelPickerControl } from "@/components/ModelPicker";
  import { SwitchModelAction } from "@/lib/no-reply-switch";
  import { I18nProvider } from "@/lib/i18n";
  import "@/styles.css";
  const control = createRef();
  const instances = [["claude", "claudeAgent", "claude-sonnet-5-5"], ["codex", "codex", "gpt-6.2-sol"],
    ["grok", "grokAgent", "grok-4.7"], ["gemini", "antigravityAgent", "gemini-4-hydrogen-high"], ["muse", "museAgent", "muse-spark-1.3"]
  ].map(([instanceId, driverKind, model]) => ({
    instanceId, driverKind, displayName: instanceId, capabilities: {},
    snapshot: { state: "available", authenticated: true }, models: { default: model, options: [{ id: model, label: model }] }
  }));
  const bot = { id: "b", threadId: "t", name: "Picker", busy: true,
    messages: [{ id: "u", role: "user", kind: "text", text: "continue", at: 1 }],
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5", mode: "pinned" } };
  let start;
  window.samples = [];
  const store = { state: { instances, selectedId: bot.id }, refreshInstances: async () => {},
    dispatch(action) {
      if (action.type === "setModel" && action.holdForSwitch) window.samples.push([action.selection.model, performance.now() - start]);
    } };
  document.addEventListener("click", () => { start = performance.now(); }, true);
  window.addEventListener("orbit:model-picker", e => {
    if (e.detail.open && document.querySelector(".model-cross-stage")) window.samples.push(["open", performance.now() - start]);
  });
  createRoot(document.getElementById("app")).render(<I18nProvider>
    <div id="switch"><SwitchModelAction onClick={() => control.current()} /></div>
    <ModelPickerControl bot={bot} switchControl={control} store={store} />
  </I18nProvider>);
`;

it.skipIf(!process.env.PLAYWRIGHT)("Switch opens the picker and commits in under 100 ms", async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
  const vite = await createServer({
    configFile: false, resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "picker",
      resolveId(id) { if (id === "/picker.jsx") return id; },
      load(id) { if (id === "/picker.jsx") return entry; },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
  });
  let browser;
  try {
    await vite.listen();
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(process.env.OMB_PICKER_ROUNDS ? 60_000 : 12_000);
    page.on("pageerror", error => console.error(error.message));
    const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    await page.route("**/*", route => {
      const url = route.request().url();
      if (url === origin + "/probe") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div><script type="module" src="/picker.jsx"></script>' });
      return url.startsWith(origin + "/") ? route.continue() : route.abort();
    });
    await page.goto(origin + "/probe");
    const models = ["gpt-6.2-sol", "grok-4.7", "muse-spark-1.3", "gemini-4-hydrogen-high"];
    const rounds = Number(process.env.OMB_PICKER_ROUNDS ?? 1);
    if (rounds > 1) {
      await page.evaluate(async ({ models, rounds }) => {
        const click = async selector => {
          for (let n = 0; n < 100; n++) {
            const target = document.querySelector(selector);
            if (target) { target.click(); await Promise.resolve(); return; }
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
          throw new Error("Missing " + selector);
        };
        for (let n = 0; n < rounds; n++) {
          for (const model of models) {
            await click("#switch button");
            await click('[data-model-cell="' + model + '"]');
            await click(".model-cross-footer button");
          }
        }
      }, { models, rounds });
      const samples = await page.evaluate(() => window.samples);
      for (const open of [true, false]) {
        const sorted = samples.filter(([name]) => (name === "open") === open).map(([, ms]) => ms).sort((a,b) => a-b);
        expect(sorted.length).toBe(models.length * rounds);
        console.log(open ? "open" : "save", sorted.length, "p95", sorted[Math.floor(sorted.length * .95)]);
      }
      return;
    }
    for (const model of models) {
      await page.locator("#switch button").click();
      await page.locator('[data-model-cell="' + model + '"]').click();
      await page.locator(".model-cross-footer button").first().click();
      await page.locator(".model-cross-stage").waitFor({ state: "hidden" });
    }
    const samples = await page.evaluate(() => window.samples);
    console.log("Switch click timings (ms)", samples.map(([name, ms]) => [name, Number(ms.toFixed(1))]));
    expect(samples.map(([name]) => name)).toEqual(models.flatMap(model => ["open", model]));
    for (const [name, ms] of samples) expect(ms, name).toBeLessThan(100);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, process.env.OMB_PICKER_ROUNDS ? 180_000 : 60_000);
