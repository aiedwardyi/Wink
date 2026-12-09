import { createWriteStream, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { applyChanges, freshRun, openWorkers, startElectron, startServer, stopAll, bridgeOf } from "./app.mjs";
import { log, playwright, processes, readJson, sleep, tree, waitFor, writeJson } from "./lib.mjs";

const INPUT = new Set(["pointerdown", "pointerup", "mousedown", "mouseup", "click", "keydown", "keyup", "keypress", "beforeinput", "input"]);
// toplevel and v8.execute doubled the trace (800 MB a run) and add nothing: devtools.timeline has RunTask for every thread
const CATEGORIES = ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-v8.cpu_profiler", "blink.user_timing", "__metadata"];

function instrument() {
  if (window.__jank) return;
  const jank = (window.__jank = { et: [], loaf: [], lt: [], probe: [], marks: [] });
  const keep = (list, row) => { list.push(row); if (list.length > 50000) list.splice(0, 10000); };
  new PerformanceObserver((list) => { for (const e of list.getEntries()) keep(jank.et, { name: e.name, start: e.startTime, dur: e.duration, ps: e.processingStart, pe: e.processingEnd, id: e.interactionId }); }).observe({ type: "event", durationThreshold: 16 });
  new PerformanceObserver((list) => { for (const e of list.getEntries()) keep(jank.loaf, { start: e.startTime, dur: e.duration, block: e.blockingDuration, scripts: e.scripts.map((s) => ({ inv: s.invoker, type: s.invokerType, src: s.sourceURL, fn: s.sourceFunctionName, pos: s.sourceCharPosition, dur: s.duration, layout: s.forcedStyleAndLayoutDuration })) }); }).observe({ type: "long-animation-frame" });
  new PerformanceObserver((list) => { for (const e of list.getEntries()) keep(jank.lt, { start: e.startTime, dur: e.duration }); }).observe({ type: "longtask" });
  for (const type of ["pointerdown", "keydown"]) {
    window.addEventListener(type, (event) => {
      const row = { type, key: event.key, ts: event.timeStamp, frame: 0 };
      keep(jank.probe, row);
      requestAnimationFrame(() => { const channel = new MessageChannel(); channel.port1.onmessage = () => { row.frame = performance.now(); }; channel.port2.postMessage(0); });
    }, { capture: true });
  }
  jank.mark = (label) => { const t = performance.now(); performance.mark(`jank:${label}`); keep(jank.marks, { label, t }); return t; };
}

async function inspector(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const socket = new WebSocket(list[0].webSocketDebuggerUrl);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  let next = 1;
  const waiting = new Map();
  socket.onmessage = (message) => { const data = JSON.parse(message.data); waiting.get(data.id)?.(data); waiting.delete(data.id); };
  const send = (method, params = {}) => new Promise((done) => { const id = next++; waiting.set(id, done); socket.send(JSON.stringify({ id, method, params })); });
  await send("Profiler.enable");
  await send("Profiler.setSamplingInterval", { interval: 1000 });
  return { send, start: () => send("Profiler.start"), stop: async () => (await send("Profiler.stop")).result?.profile, close: () => socket.close() };
}

async function startTrace(browser) {
  const session = await browser.newBrowserCDPSession();
  await session.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: CATEGORIES, excludedCategories: ["*"] } });
  return session;
}

async function stopTrace(session, file) {
  const done = new Promise((resolve) => session.once("Tracing.tracingComplete", resolve));
  await session.send("Tracing.end");
  const { stream } = await done;
  const out = createWriteStream(file);
  for (;;) {
    const { data, eof, base64Encoded } = await session.send("IO.read", { handle: stream, size: 1 << 22 });
    out.write(base64Encoded ? Buffer.from(data, "base64") : data);
    if (eof) break;
  }
  await session.send("IO.close", { handle: stream });
  await new Promise((resolve) => out.end(resolve));
  await session.detach();
  return statSync(file).size;
}

const role = (row, electronPid, serverPid) => {
  const cmd = row.cmd;
  if (row.pid === serverPid) return "server";
  if (row.pid === electronPid) return "electron-main";
  const type = cmd.match(/--type=([\w-]+)/)?.[1];
  if (type === "renderer") return "renderer";
  if (type === "gpu-process") return "gpu";
  if (type === "utility") return `utility:${cmd.match(/--utility-sub-type=([\w.]+)/)?.[1]?.split(".").pop() ?? "?"}`;
  if (type) return type;
  if (/^WinkWorker\.exe$/i.test(row.name)) return "worker-host";
  if (/stream\.mjs/.test(cmd)) return "pane-worker";
  if (/stub-engine/.test(cmd)) return "server-engine";
  if (/^(conhost|OpenConsole)\.exe$/i.test(row.name)) return "pane-console";
  if (/^(powershell|pwsh|cmd)\.exe$/i.test(row.name)) return "pane-shell";
  return `other:${row.name}`;
};

// Wink's own processes (Electron + server) against what runs inside its panes.
export async function memory(app, server, run) {
  const table = await processes();
  const inRun = (cmd) => !!run && (cmd ?? "").toLowerCase().replace(/\//g, "\\").includes(run.toLowerCase().replace(/\//g, "\\"));
  // the worker host is re-parented away from Electron, so its tree (panes) joins by run path
  const roots = [app.pid, server.pid, ...table.filter((row) => inRun(row.cmd)).map((row) => row.pid)];
  const seen = new Set();
  const rows = roots.flatMap((pid) => tree(table, pid)).filter((row) => !seen.has(row.pid) && seen.add(row.pid)).map((row) => ({ pid: row.pid, name: row.name, role: role(row, app.pid, server.pid), mb: Math.round((row.wsPrivate ?? row.ws) / 1048576), commitMb: Math.round(row.commit / 1048576) }));
  const own = rows.filter((row) => !row.role.startsWith("pane-") && row.role !== "server-engine" && !row.role.startsWith("other:"));
  const sum = (list, key = "mb") => list.reduce((total, row) => total + row[key], 0);
  return { at: Date.now(), ownMb: sum(own), ownCommitMb: sum(own, "commitMb"), allMb: sum(rows), byRole: Object.fromEntries([...new Set(rows.map((row) => row.role))].map((name) => [name, sum(rows.filter((row) => row.role === name))])), rows };
}

export async function launch(cfg, ui, { profile = true } = {}) {
  const run = freshRun(cfg);
  const ctx = { run, fixture: readJson(join(run, "fixture.json")) };
  try {
    ctx.server = await startServer(cfg, run, { ui, inspect: profile ? cfg.ports.serverInspect : undefined });
    ctx.app = await startElectron(cfg, run, ctx.server);
    const { chromium } = await playwright();
    ctx.browser = await chromium.connectOverCDP(`http://127.0.0.1:${cfg.ports.cdp}`);
    const page = ctx.page = await waitFor("app page", () => ctx.browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith(ctx.app.url)), 60_000);
    // JANK_SKIN pins the theme; fresh installs of each version otherwise get their own default
    await page.evaluate((skin) => { localStorage.setItem("omb-onboarding-done", "true"); localStorage.setItem("omb-locale", "en"); if (skin) localStorage.setItem("omb-skin", skin); }, process.env.JANK_SKIN ?? "");
    // JANK_DROP_CSS serves the app's CSS without the rules whose selector contains it, from first paint (no rebuild)
    if (process.env.JANK_DROP_CSS) {
      ctx.dropped = 0;
      const needle = process.env.JANK_DROP_CSS.replace(/\s+/g, "");
      await page.route(/\/assets\/[^/?]+\.css(\?|$)/, async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(/[^{}]*\{[^{}]*\}/g, (rule) => (rule.slice(0, rule.indexOf("{")).replace(/\s+/g, "").includes(needle) ? (ctx.dropped++, "") : rule));
        await route.fulfill({ response, body });
      });
    }
    await page.reload();
    ctx.cdp = await page.context().newCDPSession(page);
    await ctx.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.locator('aside[aria-label="Bots and navigation"] [data-sidebar-row-kind="bot"]').first().waitFor({ state: "visible", timeout: 60_000 });
    await page.evaluate(instrument);
    ctx.skin = await page.evaluate(() => document.documentElement.dataset.skin);
    ctx.sessions = await openWorkers(ctx.server, await bridgeOf(run), ctx.fixture.long.id, join(run, "repo"));
    applyChanges(run);
    return ctx;
  } catch (error) {
    if (ctx.page) {
      await ctx.page.screenshot({ path: join(run, "logs", "launch-fail.png"), timeout: 10_000 }).catch(() => {});
      writeJson(join(run, "logs", "launch-fail.json"), await ctx.page.evaluate(() => ({ url: location.href, size: [innerWidth, innerHeight], visibility: document.visibilityState, text: document.body?.innerText.slice(0, 3000) })).catch((reason) => ({ reason: String(reason) })));
    }
    await close(ctx);
    throw error;
  }
}

export async function close(ctx) {
  await ctx.browser?.close().catch(() => {});
  return stopAll(ctx.run, [ctx.app?.pid, ctx.server?.pid].filter(Boolean));
}

const rowOf = (page, bot) => page.locator(`[data-sidebar-row-kind="bot"][data-sidebar-row-id="${bot.id}"] [role="button"]`).first();
const chatOf = (page, bot) => page.locator(`[role="log"][aria-label="Conversation with ${bot.name}"]`);
const paneButton = (page) => page.locator("button[data-show-pane-button]:visible").first();
const pane = (page) => page.locator("aside[data-side-panel]");
const tab = (page, key) => page.locator(`aside[data-side-panel] [data-pane-tab="${key}"] button[role="tab"]`);

export async function openChat(page, bot) {
  await rowOf(page, bot).click();
  await chatOf(page, bot).waitFor({ state: "visible", timeout: 30_000 });
}

async function paneOpen(page, open) {
  if ((await pane(page).count()) > 0 === open) return;
  await paneButton(page).click();
  await (open ? pane(page).waitFor({ state: "visible", timeout: 10_000 }) : pane(page).waitFor({ state: "detached", timeout: 10_000 }).catch(() => pane(page).waitFor({ state: "hidden", timeout: 5_000 })));
}

// Opens every heavy tab once (first opens are timed apart from switches).
export async function warmup(ctx, timed) {
  const { page, fixture } = ctx;
  const long = fixture.long;
  await timed("first-open:long-chat", () => openChat(page, long), 2000);
  for (const [key, combo, done] of [["workers", "Alt+w", '[data-worker-list]'], ["map", "Alt+c", 'aside[data-side-panel][data-tab="map"]'], ["timeline", "Alt+l", '[data-timeline-day], .timeline-pane:not([aria-busy="true"])'], ["media", "Alt+p", '[data-media-grid], [data-media-key]']]) {
    await timed(`first-open:${key}`, async () => { await page.keyboard.press(combo); await page.locator(done).first().waitFor({ state: "visible", timeout: 30_000 }).catch(() => log("no content for", key)); }, 3000);
  }
  await timed("first-open:terminal", async () => { await page.keyboard.press("Control+Backquote"); await page.locator("[data-pane-terminal] .xterm").first().waitFor({ state: "visible", timeout: 30_000 }).catch(() => log("no xterm")); }, 3000);
  await page.keyboard.press("Escape");
  await sleep(1000);
}

export async function actions(ctx, timed, { reps = 1 } = {}) {
  const { page, fixture } = ctx;
  const long = fixture.long;
  const others = fixture.bots.filter((bot) => bot.id !== long.id).slice(0, 8);
  for (let r = 0; r < reps; r++) {
    for (const [n, bot] of others.entries()) {
      await timed(`chat-switch:other`, () => openChat(page, bot), 900);
      await timed(`chat-switch:long`, () => openChat(page, long), 1200);
    }
    for (let n = 0; n < 6; n++) {
      await timed("pane:open", () => paneOpen(page, true), 900);
      await timed("pane:close", () => paneOpen(page, false), 700);
    }
    await timed("pane:open", () => paneOpen(page, true), 0);
    for (const key of ["workers", "map", "timeline", "media", "terminal", "map", "workers", "timeline", "media", "map"]) {
      const target = tab(page, key);
      if (!(await target.count())) { log("no tab", key); continue; }
      await timed(`tab:${key}`, () => target.click(), key === "map" ? 1500 : 900);
    }
    await timed("pane:close", () => paneOpen(page, false), 0);
    // the long chat's worker rows: open one, then close it
    const rows = page.locator("[data-worker-run] button[aria-expanded]:visible");
    for (let n = 0; n < 5; n++) {
      const row = rows.nth(n);
      if (await row.count()) {
        await timed("click:worker-row", () => row.click({ timeout: 5_000 }), 700);
        await timed("click:worker-row", () => row.click({ timeout: 5_000 }), 500);
      }
      await timed("click:composer", () => page.locator("textarea[data-orbit-composer]").click(), 500);
    }
    for (const combo of ["Alt+c", "Alt+l", "Alt+p", "Escape", "Control+2", "Control+1", "Alt+w", "Escape"]) {
      await timed(`key:${combo}`, () => page.keyboard.press(combo), combo.startsWith("Control") ? 1200 : 800);
    }
  }
}

const SENTENCE = "Can you check why the sidebar jumps when a worker finishes and then fix the retry path? ";

export async function typing(ctx, timed, { chars = 120, delay = 70 } = {}) {
  const { page } = ctx;
  await openChat(page, ctx.fixture.long);
  const composer = page.locator("textarea[data-orbit-composer]:visible").first();
  await composer.click();
  const text = SENTENCE.repeat(Math.ceil(chars / SENTENCE.length)).slice(0, chars);
  await timed("typing", () => page.keyboard.type(text, { delay }), 600);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await sleep(300);
}

export function timer(ctx, order) {
  return async (label, act, settle = 600) => {
    await ctx.page.evaluate((name) => window.__jank.mark(name), label);
    const started = Date.now();
    let error = null;
    await act().catch((caught) => { error = caught.message.split("\n")[0]; });
    // End mark closes the action window: the analyzer only attributes
    // interactions that start before it, so settle sleep and later actions
    // never fold into this action's row.
    await ctx.page.evaluate((name) => window.__jank.mark(name), `${label}:end`).catch(() => {});
    order.push({ label, wallMs: Date.now() - started, error });
    await sleep(settle);
  };
}

export async function pageData(ctx) {
  return ctx.page.evaluate(() => ({ et: window.__jank.et, loaf: window.__jank.loaf, lt: window.__jank.lt, probe: window.__jank.probe, marks: window.__jank.marks, origin: performance.timeOrigin }));
}

export { INPUT, inspector, startTrace, stopTrace };
