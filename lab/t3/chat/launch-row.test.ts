import "../../../.claude/skills/verify-wink/hidden.cjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright";
import { build, type Plugin } from "vite";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import type { Message } from "../../../src/state/store-types.ts";
import { TRANSCRIPT_TAIL_SIZE } from "../../../src/lib/transcript-window.ts";
import { startBridge, type Assets } from "./bridge.ts";
import { botId, instance } from "./chat.ts";
import { eventFixture } from "./fixture.ts";
import { launchRows } from "./launch-row.ts";
import { trialView } from "./view-build.ts";

const root = resolve(import.meta.dirname, "../../..");
const scratch = join(root, ".omb-scratch");

test("the launch transform is confined to the two chat components and rejects missing or duplicate slots", () => {
  for (const name of ["ChatView", "WorkerRows"]) {
    const id = "/src/components/" + name + ".tsx";
    const source = readFileSync(join(root, id), "utf8");
    assert.throws(() => launchRows.transform("", id), /Unexpected/);
    assert.throws(() => launchRows.transform(source + source, id), /Unexpected/);
    assert.equal(launchRows.transform(source, "/src/components/GroupView.tsx"), undefined);
  }
});

const sessionId = "aaaaaaaa-live";
const label = "REVIEW | Sonnet 5.5 | medium";
function history() {
  const rows: Message[] = [];
  const add = (kind: Message["kind"], text: string, extra: Partial<Message> = {}) => rows.push({
    id: String(rows.length), parentId: rows.at(-1)?.id ?? null, at: Date.now(), role: "bot", kind, text, ...extra,
  });
  const launch = (id: string, name: string, extra?: Partial<Message>) =>
    add("launch", "Launched " + name + "\nWorking folder: private\nSession: " + id, extra);
  add("text", "릴리스 검토를 부탁합니다. " + ["fixture-project", "example.invalid"].join("@"), { role: "user" });
  for (let i = 0; i < TRANSCRIPT_TAIL_SIZE; i++) add("text", "Update " + i);
  launch(sessionId, label);
  for (let i = 0; i < 100; i++) {
    add("note", "[pane aaaaaaaa] [" + label + "] from Wink (trial): Prompt", {
      workerPermission: i % 2 ? "closed" : "open", workerSessionId: sessionId,
    });
  }
  launch("bbbbbbbb-main", "MAIN");
  launch("cccccccc-old", "OLD");
  launch("dddddddd-other", "OTHER-WORKSPACE-RELEASE-REVIEW", {
    from: { botId: "other", name: "Alternate workspace reviewer", color: "blue" },
  });
  add("note", "[pane eeeeeeee] [SHARED] from Wink (trial): Prompt");
  add("note", "Standalone note");
  return rows;
}

async function assets() {
  // Only the bare test entry receives an opener. The Wink shell stays untouched.
  const mock: Plugin = {
    name: "mock-worker-launch", enforce: "pre",
    transform(source, id) {
      if (id.endsWith("/lab/t3/chat/entry.tsx")) return source.replace("<ChatView bot={bot} />",
        "<ChatView bot={bot} onOpenWorkerLaunch={id => window.opened.push(id)} />");
    },
  };
  const result = await build({
    root, configFile: false, envFile: false, logLevel: "error", cacheDir: join(scratch, "vite"),
    plugins: [launchRows, trialView, mock, tailwindcss({ optimize: false })],
    resolve: { alias: { "@": join(root, "src") } }, worker: { format: "es" },
    build: { target: "chrome140", write: false, minify: false, copyPublicDir: false,
      rollupOptions: { input: join(import.meta.dirname, "index.html") } },
  });
  const files: Assets = new Map();
  for (const bundle of Array.isArray(result) ? result : [result]) {
    assert.ok("output" in bundle);
    for (const file of bundle.output) {
      const name = file.fileName;
      const content = file.type === "chunk" ? file.code : file.source;
      if (name.endsWith(".html")) files.set("/", { mime: "text/html", content });
      else if (name.endsWith(".js")) files.set("/" + name, { mime: "text/javascript", content });
      else if (name.endsWith(".css")) files.set("/" + name, { mime: "text/css", content });
    }
  }
  const fonts = join(root, "public/fonts");
  for (const name of readdirSync(fonts)) {
    if (name.endsWith(".woff2")) files.set("/fonts/" + name, { mime: "font/woff2", content: readFileSync(join(fonts, name)) });
  }
  const avatar = "avatars/icon-35-wink-lavender.png";
  files.set("/" + avatar, { mime: "image/png", content: readFileSync(join(root, "public", avatar)) });
  return files;
}

test("the isolated Wink row stays inert and only a confirmed worker opens in the mock", { timeout: 120000 }, async t => {
  const fixture = eventFixture();
  const bridge = await startBridge(fixture.open, await assets(), { sidebar: true, live: {
    instances: [instance], selection: { instanceId: instance.instanceId, model: "gpt-5.4" }, history: history(),
  } });
  t.after(() => bridge.close());
  const browser = await chromium.launch({
    executablePath: join(scratch, "chromium/chrome-headless-shell.exe"), headless: true,
    args: ["--mute-audio", "--disable-background-networking", "--disable-component-update",
      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const shots = mkdtempSync(join(scratch, "launch-row-"));
  t.diagnostic(shots);
  const panes = [
    { sessionId: "aaaaaaaa-peer" }, { sessionId }, { sessionId: "bbbbbbbb-main", main: true },
    { sessionId: "cccccccc-old", exited: true }, { sessionId: "dddddddd-other" },
    { sessionId: "eeeeeeee-one" }, { sessionId: "eeeeeeee-two" },
  ];
  const errors: string[] = [];
  for (const [width, font, mock] of [[undefined, "", false], [360, "", false], [392, "", false],
    [392, "Verdana", false], [undefined, "", true]] as const) {
    const page = await browser.newPage({ ...pictureContext(width), serviceWorkers: "block", permissions: [], acceptDownloads: false });
    page.setDefaultTimeout(8000);
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", socket => socket.close());
    let roster = { botId, panes };
    const reads: string[] = [];
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== bridge.origin) return route.abort();
      if (url.pathname.endsWith("/terminal")) {
        reads.push(req.method() + " " + url.pathname + url.search);
        return mock ? route.fulfill({ json: roster }) : route.abort();
      }
      return route.continue({ headers: { ...req.headers(), "x-trial": bridge.token, "x-trial-page": "fixture" } });
    });
    await page.addInitScript(authorized => {
      if (!authorized) window.__winkT3Lab = "wink";
      Object.assign(window, { opened: [] });
    }, mock);
    await page.goto(bridge.origin);
    const rows = page.locator("[data-orbit-transcript] [data-worker-run]");
    const buttons = rows.locator("button");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 5);
    assert.equal(await rows.first().evaluate(el => el.closest("[data-mid]")?.getAttribute("data-mid")), String(TRANSCRIPT_TAIL_SIZE + 101));
    assert.equal(await rows.locator("[aria-expanded], [data-fold], [data-orbit-worker], .lucide-chevron-down").count(), 0);
    assert.doesNotMatch((await rows.allTextContents()).join(""), /Prompt|private|Session:|\[pane/);
    assert.match(await rows.first().innerText(), /REVIEW[\s\S]+Sonnet 5\.5[\s\S]+Working/);
    if (!mock) {
      assert.equal(await buttons.count(), 0);
      await rows.first().click();
      if (!width) {
        await page.locator("[data-trial-earlier]").click();
        await page.getByText(/릴리스 검토/).waitFor();
        assert.equal(await rows.count(), 5);
      }
      await shootPicture(page, join(shots, (width ?? "desktop") + font + ".png"), shots, { font });
      assert.ok(await page.evaluate(() => [...document.images].every(image => image.naturalWidth)));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByRole("button", { name: "Note", exact: true }).click();
      await page.locator("[data-orbit-note]").getByText("Standalone note").waitFor();
      assert.deepEqual(reads, []);
      assert.deepEqual(await page.evaluate("window.opened"), []);
    } else {
      await buttons.first().waitFor();
      assert.equal(await buttons.count(), 1);
      assert.equal(await buttons.getAttribute("aria-description"), "Open terminal");
      await buttons.click();
      assert.deepEqual(await page.evaluate("window.opened"), [sessionId]);
      const refresh = async (next: typeof roster) => {
        roster = next;
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      };
      await refresh({ botId: "other", panes });
      await buttons.waitFor({ state: "detached" });
      assert.match(await rows.first().innerText(), /Working/);
      await refresh({ botId, panes });
      await buttons.waitFor();
      await refresh({ botId, panes: panes.filter(pane => pane.sessionId !== sessionId) });
      await buttons.waitFor({ state: "detached" });
      assert.match(await rows.first().innerText(), /Ended/);
      await rows.first().click();
      assert.deepEqual(await page.evaluate("window.opened"), [sessionId]);
      assert.ok(reads.every(path => path === "GET /api/bots/" + botId + "/terminal?panes=1"));
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(fixture.calls, []);
});
