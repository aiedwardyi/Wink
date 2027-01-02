import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import tailwindcss from "@tailwindcss/vite";
import { it, expect } from "vitest";
import { createServer } from "vite";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ModelPickerControl } from "@/components/ModelPicker";
  import { ModelIndexSection } from "@/components/ModelIndexSection";
  import { I18nProvider } from "@/lib/i18n";
  import "@/styles.css";
  const mode = location.search.slice(1);
  localStorage.setItem("omb-model-picker-view", mode === "phone" ? "quick" : "dial");
  const options = [{ id: "grok-4.7", label: "Grok 4.7" }];
  if (mode === "with" || mode === "phone") options.push({ id: "grok-5-beta", label: "Grok 5" });
  const instances = [{
    instanceId: "grok", driverKind: "grokAgent", displayName: "Grok",
    capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
    snapshot: { state: "available", authenticated: true }, models: { default: "grok-4.7", options },
  }];
  const bot = { id: "b", threadId: "t", name: "Picker", messages: [],
    modelSelection: { instanceId: "grok", model: "grok-4.7", effort: "high", mode: "pinned" } };
  function Picker() {
    const [modelSelection, select] = React.useState(bot.modelSelection);
    const store = { state: { instances, selectedId: bot.id }, refreshInstances: async () => {},
      dispatch(action) { if (action.type === "setModel") select(window.selection = action.selection); } };
    return <ModelPickerControl bot={{ ...bot, modelSelection }} store={store} dial defaultOpen />;
  }
  createRoot(document.getElementById("app")).render(<I18nProvider>
    {mode === "index" ? <div className="p-6"><ModelIndexSection /></div> :
      <Picker />}
  </I18nProvider>);
`;

it.skipIf(!process.env.PLAYWRIGHT)("keeps Grok 5 scores public and picks the listed model only on eligible logins", async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
  const vite = await createServer({
    configFile: false, resolve: { alias: { "@": resolve("src") } },
    cacheDir: join(tmpdir(), "grok-picker-vite"), esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "picker",
      resolveId(id) { if (id === "/picker.jsx") return id; },
      load(id) { if (id === "/picker.jsx") return entry; },
      transform(code, id) {
        if (id.endsWith("/ModelIndexSection.tsx")) return code.replace("const { state } = useStore();", "const state = { instances: [] };");
      },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
  });
  let browser;
  try {
    await vite.listen();
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    const page = await browser.newPage({ reducedMotion: "reduce", colorScheme: "dark", viewport: { width: 1200, height: 820 } });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/probe") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="en" data-skin="astra-dark"><body><div id="app"></div><script type="module" src="/picker.jsx"></script></body></html>' });
      return url.origin === origin ? route.continue() : route.abort();
    });
    const open = mode => page.goto(origin + "/probe?" + mode);
    const capture = async name => {
      if (!process.env.GROK_EVIDENCE) return;
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.allSettled(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished));
      });
      await page.screenshot({ path: join(process.env.GROK_EVIDENCE, name + ".png"), animations: "disabled" });
    };
    await open("without");
    await page.locator('[data-model-cell="grok-4.7"][aria-pressed=true]').waitFor();
    expect(await page.locator('[data-model-cell^="grok-5"]').count()).toBe(0);
    await capture("without");
    await open("with");
    await page.locator('[data-model-cell="grok-5-beta"]').click();
    await page.locator('[data-model-cell="grok-5-beta"][aria-pressed=true]').waitFor();
    await page.locator(".dial-effort b", { hasText: "Medium" }).waitFor();
    await capture("with");
    await page.locator("[data-dial-pick]").click();
    await page.waitForFunction(() => window.selection);
    expect(await page.evaluate(() => window.selection)).toMatchObject({ model: "grok-5-beta", effort: "medium" });
    await open("index");
    await page.locator('[data-mi-stop="grok-5:medium"]').waitFor();
    await page.locator('[data-mi-stop="grok-5:medium"]').evaluate(el => el.focus());
    await capture("index");
    await page.setViewportSize({ width: 390, height: 844 });
    await open("phone");
    await page.locator('[data-quick-model="grok-5-beta"]').click();
    await page.locator('[data-quick-effort="medium"][aria-checked=true]').waitFor();
    expect(await page.locator("[data-quick-effort]").evaluateAll(nodes => nodes.map(n => n.dataset.quickEffort))).toEqual(["low", "medium", "high", "max"]);
    await capture("phone");
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60000);
