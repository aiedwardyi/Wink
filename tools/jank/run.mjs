// Jank harness: a throwaway Wink (stub engines, hidden window, own data) under 10 streaming workers and a 5k-row chat.
// HOME=<scratch dir> PORT=<free port, uses PORT..PORT+4> ROOT=<checkout> node tools/jank/run.mjs <build|fixture|timing|why|split|census|leak|soak|analyze|report> [args]
// Run anything that starts Electron or vite through the shared heavy-run lock; ROOT may be another checkout (it reuses this harness).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildFixture } from "./fixture.mjs";
import { config, KIT, log, portsFree, readJson, sleep, writeJson } from "./lib.mjs";
import { actions, close, inspector, launch, memory, openChat, pageData, startTrace, stopTrace, timer, typing, warmup } from "./measure.mjs";
import { aggregate, analyzeRun, causes, soakSummary } from "./report.mjs";

const [command = "help", ...rest] = process.argv.slice(2);
const cfg = config();
// the app's own commit, so this harness's commit on top doesn't rename what is measured
const sha = execFileSync("git", ["log", "-1", "--format=%H", "--", ".", ":(exclude)tools/jank"], { cwd: cfg.root, encoding: "utf8", windowsHide: true }).trim().slice(0, 9);
const ui = join(cfg.home, "ui", sha);
const results = join(cfg.home, "results");

function build() {
  const options = { root: cfg.root, configFile: join(cfg.root, "vite.config.ts"), configLoader: "runner", cacheDir: join(cfg.home, "vite-cache", sha), logLevel: "warn", build: { outDir: ui, emptyOutDir: true, sourcemap: "hidden" } };
  const result = spawnSync(process.execPath, ["--require", join(KIT, "hidden.cjs"), "--input-type=module", "-e", 'await (await import("vite")).build(JSON.parse(process.env.WINK_VITE))'], { cwd: cfg.root, env: { ...process.env, WINK_VITE: JSON.stringify(options) }, stdio: "inherit", windowsHide: true });
  if (result.status !== 0) throw new Error("vite build failed");
  log("built", ui);
}

async function timing(out) {
  mkdirSync(out, { recursive: true });
  const order = [];
  const meta = { root: cfg.root, sha, ui, started: new Date().toISOString(), order };
  const mem = [];
  let ctx;
  try {
    ctx = await launch(cfg, ui);
    const { page } = ctx;
    meta.skin = ctx.skin;
    meta.dropped = ctx.dropped;
    const timed = timer(ctx, order);
    const main = await inspector(cfg.ports.mainInspect);
    const server = await inspector(cfg.ports.serverInspect);
    await main.start();
    await server.start();
    mem.push(await memory(ctx.app, ctx.server, ctx.run));
    let session = await startTrace(ctx.browser);
    await sleep(3000);
    await warmup(ctx, timed);
    await page.keyboard.press("Alt+c");
    await sleep(4000);
    meta.codeErrors = await page.getByText(/Could not load changes/).count();
    meta.codeRetries = await page.getByRole("button", { name: /^Retry$/ }).count();
    await page.keyboard.press("Escape");
    await sleep(800);
    await timed("idle:chat", () => sleep(25_000), 0);
    await timed("idle:terminal", async () => { await page.keyboard.press("Control+Backquote"); await sleep(25_000); await page.keyboard.press("Escape"); }, 1000);
    meta.traceA = await stopTrace(session, join(out, "trace-a.json"));
    mem.push(await memory(ctx.app, ctx.server, ctx.run));
    session = await startTrace(ctx.browser);
    await sleep(1000);
    await actions(ctx, timed);
    await typing(ctx, timed);
    await page.keyboard.press("Control+Backquote");
    await sleep(1500);
    await typing(ctx, timed);
    await page.keyboard.press("Escape");
    await sleep(1000);
    meta.traceB = await stopTrace(session, join(out, "trace-b.json"));
    writeJson(join(out, "main.cpuprofile"), await main.stop());
    writeJson(join(out, "server.cpuprofile"), await server.stop());
    main.close();
    server.close();
    writeJson(join(out, "page.json"), await pageData(ctx));
    mem.push(await memory(ctx.app, ctx.server, ctx.run));
    await page.screenshot({ path: join(out, "end.png"), timeout: 10_000 }).catch(() => {});
  } finally {
    meta.ended = new Date().toISOString();
    writeJson(join(out, "memory.json"), mem);
    writeJson(join(out, "run.json"), meta);
    if (ctx) meta.leftRunning = (await close(ctx)).length;
    writeJson(join(out, "run.json"), meta);
  }
}

async function soak(out, minutes) {
  mkdirSync(out, { recursive: true });
  const order = [];
  const meta = { root: cfg.root, sha, ui, started: new Date().toISOString(), minutes, order };
  const mem = [];
  let ctx;
  try {
    ctx = await launch(cfg, ui);
    const { page, fixture } = ctx;
    meta.skin = ctx.skin;
    const timed = timer(ctx, order);
    await openChat(page, fixture.long);
    // sampled allocations still alive at the end name what holds the hour's memory
    const main = await inspector(cfg.ports.mainInspect);
    const server = await inspector(cfg.ports.serverInspect);
    const heaps = { renderer: (method, params) => ctx.cdp.send(method, params), main: async (method, params) => (await main.send(method, params)).result, server: async (method, params) => (await server.send(method, params)).result };
    for (const send of Object.values(heaps)) { await send("HeapProfiler.enable"); await send("HeapProfiler.startSampling", { samplingInterval: 65536 }); }
    const start = Date.now();
    for (let minute = 0; minute <= minutes; minute++) {
      const sample = await memory(ctx.app, ctx.server, ctx.run);
      sample.minute = minute;
      sample.heapMb = Math.round((await ctx.cdp.send("Runtime.getHeapUsage")).usedSize / 1048576);
      mem.push(sample);
      writeJson(join(out, "memory.json"), mem);
      log(`soak ${minute}/${minutes} min own ${sample.ownMb} MB all ${sample.allMb} MB heap ${sample.heapMb} MB`);
      if (minute === minutes) break;
      if (minute % 2 === 1) {
        await timed("soak:cycle", async () => {
          await openChat(page, fixture.bots[1 + (minute % 8)]);
          await openChat(page, fixture.long);
          await page.keyboard.press("Alt+c");
          await sleep(2500);
          await page.keyboard.press("Alt+l");
          await sleep(1500);
          await page.keyboard.press("Escape");
          await page.locator("textarea[data-orbit-composer]").click();
          await page.keyboard.type("checking the workers again", { delay: 60 });
          await page.keyboard.press("Control+a");
          await page.keyboard.press("Backspace");
        }, 0);
      }
      await sleep(Math.max(0, start + (minute + 1) * 60_000 - Date.now()));
    }
    for (const [name, send] of Object.entries(heaps)) writeJson(join(out, `${name}.heapprofile`), (await send("HeapProfiler.getSamplingProfile"))?.profile ?? null);
    main.close();
    server.close();
    writeJson(join(out, "page.json"), await pageData(ctx));
  } finally {
    meta.ended = new Date().toISOString();
    writeJson(join(out, "run.json"), meta);
    if (ctx) meta.leftRunning = (await close(ctx)).length;
    writeJson(join(out, "run.json"), meta);
  }
}

// Chrome's invalidation tracking while typing in the long chat: which DOM change (and JS stack) restyles what
async function why(out) {
  mkdirSync(out, { recursive: true });
  const meta = { root: cfg.root, sha, ui, started: new Date().toISOString() };
  let ctx;
  try {
    ctx = await launch(cfg, ui, { profile: false });
    meta.skin = ctx.skin;
    meta.dropped = ctx.dropped;
    const { page, fixture } = ctx;
    await openChat(page, fixture.long);
    await sleep(3000);
    const session = await ctx.browser.newBrowserCDPSession();
    await session.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.invalidationTracking", "disabled-by-default-devtools.timeline.stack", "blink.user_timing", "__metadata"], excludedCategories: ["*"] } });
    await page.evaluate(() => performance.mark("jank:why:idle"));
    await sleep(4000);
    await page.evaluate(() => performance.mark("jank:why:typing"));
    await page.locator("textarea[data-orbit-composer]:visible").first().click();
    await page.keyboard.type("checking why the styles go stale", { delay: 120 });
    await page.evaluate(() => performance.mark("jank:why:end"));
    await sleep(500);
    meta.trace = await stopTrace(session, join(out, "trace-why.json"));
  } finally {
    meta.ended = new Date().toISOString();
    if (ctx) meta.leftRunning = (await close(ctx)).length;
    writeJson(join(out, "run.json"), meta);
  }
}

// Chrome's allocator dump (memory-infra) for every process, so non-JS renderer growth has a name
async function memoryDump(ctx, file) {
  const session = await ctx.browser.newBrowserCDPSession();
  await session.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: ["disabled-by-default-memory-infra", "__metadata"], excludedCategories: ["*"], memoryDumpConfig: { triggers: [] } } });
  const dump = await session.send("Tracing.requestMemoryDump", { deterministic: true, levelOfDetail: "detailed" });
  await stopTrace(session, file);
  return dump.success;
}

// a short soak with allocator dumps at the start and end (most renderer growth lands in the first 15 minutes)
async function split(out, minutes) {
  mkdirSync(out, { recursive: true });
  const order = [];
  const meta = { root: cfg.root, sha, ui, started: new Date().toISOString(), minutes, order };
  const mem = [];
  let ctx;
  try {
    ctx = await launch(cfg, ui, { profile: false });
    meta.skin = ctx.skin;
    const { page, fixture } = ctx;
    const timed = timer(ctx, order);
    await openChat(page, fixture.long);
    await sleep(5000);
    meta.dumpStart = await memoryDump(ctx, join(out, "dump-start.json"));
    const start = Date.now();
    for (let minute = 0; minute < minutes; minute++) {
      const sample = await memory(ctx.app, ctx.server, ctx.run);
      sample.minute = minute;
      mem.push(sample);
      writeJson(join(out, "memory.json"), mem);
      if (minute % 2 === 1) await timed("soak:cycle", () => lightCycle(page, fixture, minute), 0);
      await sleep(Math.max(0, start + (minute + 1) * 60_000 - Date.now()));
    }
    mem.push({ ...(await memory(ctx.app, ctx.server, ctx.run)), minute: minutes });
    writeJson(join(out, "memory.json"), mem);
    meta.dumpEnd = await memoryDump(ctx, join(out, "dump-end.json"));
  } finally {
    meta.ended = new Date().toISOString();
    if (ctx) meta.leftRunning = (await close(ctx)).length;
    writeJson(join(out, "run.json"), meta);
  }
}

async function lightCycle(page, fixture, n) {
  await openChat(page, fixture.bots[1 + (n % 8)]);
  await openChat(page, fixture.long);
  await page.keyboard.press("Alt+c");
  await sleep(2500);
  await page.keyboard.press("Alt+l");
  await sleep(1500);
  await page.keyboard.press("Escape");
  await page.locator("textarea[data-orbit-composer]").click();
  await page.keyboard.type("checking the workers again", { delay: 60 });
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
}

// which containers hold the DOM: all nodes alive after GC (detached too) vs the attached tree, by fan-out container
function domTally() {
  const size = new Map();
  const count = (el) => { let n = 1; for (const child of el.children) n += count(child); size.set(el, n); return n; };
  const total = count(document.body);
  const name = (el) => { const data = [...el.attributes].filter((a) => a.name.startsWith("data-")).map((a) => (a.value && a.value.length < 24 ? `${a.name}=${a.value}` : a.name)).slice(0, 4).join(" "); const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 4).join(".") : ""; return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls ? "." + cls : ""}${data ? " [" + data + "]" : ""}`; };
  const containers = [];
  for (const [el, n] of size) {
    if (n < total * 0.02) continue;
    if (Math.max(0, ...[...el.children].map((child) => size.get(child))) >= n * 0.6) continue;
    containers.push({ el: name(el), nodes: n, children: el.children.length, visible: el.checkVisibility({ contentVisibilityAuto: false }) });
  }
  containers.sort((a, b) => b.nodes - a.nodes);
  let text = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) text++;
  return { elements: total, text, codeRows: document.querySelectorAll(".map-code-row").length, kept: [...document.querySelectorAll("[data-kept]")].map((el) => ({ el: name(el), nodes: size.get(el) ?? 0 })), containers: containers.slice(0, 12) };
}

async function census(out) {
  mkdirSync(out, { recursive: true });
  const meta = { root: cfg.root, sha, ui, started: new Date().toISOString(), snapshots: [] };
  let ctx;
  try {
    ctx = await launch(cfg, ui, { profile: false });
    meta.skin = ctx.skin;
    const { page, fixture } = ctx;
    const snap = async (at) => {
      await ctx.cdp.send("HeapProfiler.collectGarbage");
      const counters = await ctx.cdp.send("Memory.getDOMCounters");
      const mem = await memory(ctx.app, ctx.server, ctx.run);
      meta.snapshots.push({ at, counters, rendererMb: mem.byRole?.renderer, dom: await page.evaluate(domTally) });
      writeJson(join(out, "run.json"), meta);
    };
    await openChat(page, fixture.long);
    await sleep(3000);
    await snap("start");
    for (let n = 1; n <= 4; n++) {
      await lightCycle(page, fixture, n);
      await sleep(2000);
      if (n === 1 || n === 4) await snap(`after ${n} cycle${n > 1 ? "s" : ""}`);
    }
  } finally {
    meta.ended = new Date().toISOString();
    if (ctx) meta.leftRunning = (await close(ctx)).length;
    writeJson(join(out, "run.json"), meta);
  }
}

// which action leaks detached DOM, plus a renderer heap snapshot whose retainer paths name the holder
async function leak(out) {
  mkdirSync(out, { recursive: true });
  const meta = { root: cfg.root, sha, ui, started: new Date().toISOString(), snapshots: [] };
  let ctx;
  try {
    ctx = await launch(cfg, ui, { profile: false });
    meta.skin = ctx.skin;
    const { page, fixture } = ctx;
    const snap = async (at) => {
      await ctx.cdp.send("HeapProfiler.collectGarbage");
      meta.snapshots.push({ at, counters: await ctx.cdp.send("Memory.getDOMCounters"), attached: await page.evaluate(() => document.getElementsByTagName("*").length) });
      writeJson(join(out, "run.json"), meta);
    };
    await openChat(page, fixture.long);
    await sleep(3000);
    await snap("start");
    for (let n = 1; n <= 3; n++) { await openChat(page, fixture.bots[n]); await openChat(page, fixture.long); await sleep(1000); }
    await snap("chat switch x3");
    for (let n = 1; n <= 3; n++) { await page.keyboard.press("Alt+c"); await sleep(2500); await page.keyboard.press("Escape"); await sleep(1000); }
    await snap("code tab open/close x3");
    for (let n = 1; n <= 3; n++) { await page.keyboard.press("Alt+l"); await sleep(1500); await page.keyboard.press("Escape"); await sleep(1000); }
    await snap("timeline open/close x3");
    await page.locator("textarea[data-orbit-composer]").click();
    for (let n = 1; n <= 3; n++) { await page.keyboard.type("checking the workers again", { delay: 60 }); await page.keyboard.press("Control+a"); await page.keyboard.press("Backspace"); }
    await snap("typing x3");
    await ctx.cdp.send("HeapProfiler.enable");
    const chunks = [];
    ctx.cdp.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => chunks.push(chunk));
    await ctx.cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
    writeFileSync(join(out, "renderer.heapsnapshot"), chunks.join(""));
  } finally {
    meta.ended = new Date().toISOString();
    if (ctx) meta.leftRunning = (await close(ctx)).length;
    writeJson(join(out, "run.json"), meta);
  }
}

const nextDir = (prefix) => { mkdirSync(results, { recursive: true }); let n = 1; while (existsSync(join(results, `${prefix}-${n}`))) n++; return join(results, `${prefix}-${n}`); };

if (command === "build") build();
else if (command === "fixture") { await portsFree(Object.values(cfg.ports)); await buildFixture(cfg); }
else if (command === "timing") {
  await portsFree(Object.values(cfg.ports));
  const out = nextDir(`${rest[0] ?? sha}-timing`);
  await timing(out);
  // JANK_ANALYZE=0 leaves parsing to a later "analyze", outside the shared heavy-run lock
  if (process.env.JANK_ANALYZE === "0") log(out);
  else {
    const summary = await analyzeRun(out, { ui, root: cfg.root });
    log(out, JSON.stringify({ t1: summary.t1, t2: summary.t2, t3: summary.t3 }));
  }
} else if (command === "why") {
  await portsFree(Object.values(cfg.ports));
  const out = nextDir(`${rest[0] ?? sha}-why`);
  await why(out);
  log(out);
} else if (command === "split") {
  await portsFree(Object.values(cfg.ports));
  const out = nextDir(`${rest[0] ?? sha}-split`);
  await split(out, Number(rest[1] ?? 15));
  log(out);
} else if (command === "census") {
  await portsFree(Object.values(cfg.ports));
  const out = nextDir(`${rest[0] ?? sha}-census`);
  await census(out);
  log(out);
} else if (command === "leak") {
  await portsFree(Object.values(cfg.ports));
  const out = nextDir(`${rest[0] ?? sha}-leak`);
  await leak(out);
  log(out);
} else if (command === "soak") {
  await portsFree(Object.values(cfg.ports));
  await soak(nextDir(`${rest[0] ?? sha}-soak`), Number(rest[1] ?? 60));
} else if (command === "analyze") {
  const summary = await analyzeRun(rest[0], { ui: rest[1] ?? ui, root: rest[2] ?? cfg.root });
  log(JSON.stringify({ t1: summary.t1, t2: summary.t2, t3: summary.t3 }));
} else if (command === "report") {
  const groups = {};
  for (const name of readdirSync(results)) {
    const file = join(results, name, "summary.json");
    if (!name.includes("-timing-") || !existsSync(file)) continue;
    (groups[name.replace(/-timing-\d+$/, "")] ??= []).push(readJson(file));
  }
  const soaks = readdirSync(results).filter((name) => /-soak-\d+$/.test(name) && existsSync(join(results, name, "memory.json"))).map((name) => {
    const meta = readJson(join(results, name, "run.json"));
    const summary = soakSummary(join(results, name), { ui: meta.ui, root: meta.root });
    const heaps = Object.entries(summary.heaps).map(([where, heap]) => `- ${where} live sampled ${heap.liveMb} MB: ${heap.app.slice(0, 6).map((row) => `${row.mb} MB ${row.key}`).join("; ")}`);
    return [`## ${name} memory (MB private, own = Electron + server)`, ...summary.samples.map((sample) => `- min ${sample.minute}: own ${sample.ownMb}, all ${sample.allMb}, renderer heap ${sample.heapMb}, ${Object.entries(sample.byRole).map(([role, mb]) => `${role} ${mb}`).join(", ")}`), `- peak own ${summary.peakOwnMb}`, ...heaps].join("\n");
  });
  const text = [aggregate(groups), "", ...Object.entries(groups).map(([version, list]) => `## ${version} top blocked app frames (mean ms per run)\n${causes(list).map((row) => `- ${row.ms} ms ${row.key}`).join("\n")}`), ...soaks].join("\n");
  writeFileSync(join(results, "report.md"), text);
  console.log(text);
} else console.log("usage: HOME=<scratch> PORT=<port> ROOT=<checkout> node tools/jank/run.mjs build|fixture|timing [label]|why [label]|split [label] [minutes]|census [label]|leak [label]|soak [label] [minutes]|analyze <dir> [ui] [root]|report");
