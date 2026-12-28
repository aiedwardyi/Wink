import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { Window } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ observations: [], failures: new Set(), commands: [], calls: [], events: {}, values: new Map(), targets: [], windows: new Map(), failInput: false, onClick: null, viewport: null, scrollFails: 0, remeasure: null, pages: {} }));
vi.mock("./verify-cdp.mjs", () => ({ attach: page => ({
  async send(method, params) {
    f.commands.push(method); f.calls.push({ tile: page.tile, method, params });
    if (method !== "Input.dispatchMouseEvent") return;
    if (f.failInput) throw new Error("Input failed");
    const window = f.windows.get(page.tile);
    if (window && params.type === "mouseReleased") window.document.querySelector("button").click();
    if (params.type === "mouseReleased") f.onClick?.(f.events[page.tile]);
  },
  on(name, handler) { (f.events[page.tile] ??= {})[name] = handler; return () => {}; },
  async ev(expression) {
    if (expression.startsWith("(async fresh")) return f.pages[page.tile]?.run(expression);
    if (expression.startsWith("lv.allow(")) return f.windows.get(page.tile)?.eval(expression);
    if (expression.includes("document.fonts")) return true;
    if (expression.includes("!!document.querySelector")) return true;
    if (expression.includes("const { all, visible, where }")) return f.targets;
    if (expression.includes("const n = globalThis.lvWatchTargets")) return { x: 20, y: 30, scrollY: 40 };
    if (expression.startsWith("((wheres, locate)")) return f.remeasure?.(page.tile, JSON.parse(/^\(\(wheres, locate\) => .*\)\((\[.*?\]), where =>/s.exec(expression)[1]), expression) ?? null;
    if (expression.startsWith("({ height: innerHeight")) return f.viewport ?? [...f.values.values()].find(v => v.viewport)?.viewport;
    if (expression.includes("scrollTo({ top:") && f.scrollFails-- > 0) throw new Error("Scroll failed");
    if (expression.includes("scrollTo({ top:")) { f.pages[page.tile]?.scrolled?.(); return Number(/top: (\d+)/.exec(expression)[1]); }
    const rule = expression.includes('const rows = [], range') ? "wraps" : expression.includes('const rows = [], nodes') ? "details" : expression.includes('all("img[src]') ? "errors" : expression.includes('all("a[href]").filter(visible)') ? "links" : expression.includes("scrollWidth") ? "scroll" : expression.includes("const controls") ? "menu" : "copy";
    f.observations.push(`${page.tile}:${rule}`);
    if (f.failures.has(`${page.tile}:${rule}`)) throw new Error("Unsupported color or removed node");
    if (f.values.has(rule)) return structuredClone(f.values.get(rule));
    return { errors: { images: [] }, links: { links: [] }, scroll: { width: 392, scrollWidth: 392 }, menu: { links: [], menu: false }, copy: { texts: [] }, details: { rows: [] }, wraps: { rows: [] } }[rule];
  },
  close() {},
}) }));
import { runHiddenVerify } from "./verify-hidden.mjs";
import { createVerifyFonts } from "./verify-fonts.mjs";
import { siteRevision, startSiteServer } from "./verify-site-server.mjs";

afterEach(async () => { vi.useRealTimers(); f.observations = []; f.failures.clear(); f.commands = []; f.calls = []; f.events = {}; f.values.clear(); f.targets = []; f.failInput = false; f.onClick = null; f.viewport = null; f.scrollFails = 0; f.remeasure = null; f.pages = {}; for (const window of f.windows.values()) await window.happyDOM.close(); f.windows.clear(); });
function input() {
  const aborter = new AbortController();
  const pages = Object.fromEntries(["desktop", "phone"].map(tile => [tile, Object.assign(new EventEmitter(), { tile, loadURL: vi.fn(async () => {}) })]));
  return { runId: "run-123456", site: "index.html", url: "http://127.0.0.1:1234/index.html", pages, hidden: true, signal: aborter.signal, aborter, emit: vi.fn(), progress: vi.fn(), blockedUrls: () => [], revisionUnchanged: vi.fn(async () => true) };
}

it("runs phone layout and page-error checks with fonts discovered from loopback responses", async () => {
  const sheet = "https://fonts.googleapis.com/css2?family=Roboto", font = "https://fonts.gstatic.com/s/pinned.woff2", requests = [];
  const upstream = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<link rel="stylesheet" href="${sheet}"><button>Menu</button>`));
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  let server, fonts;
  try {
    const root = `http://127.0.0.1:${upstream.address().port}/`, entry = "index.html";
    server = await startSiteServer({ root, entry, revision: await siteRevision({ root, entry }) });
    fonts = createVerifyFonts({ fontUrls: server.fontUrls, request(url, options, callback) {
      requests.push({ url, options });
      const req = new EventEmitter();
      req.end = () => queueMicrotask(() => {
        const res = new PassThrough(); res.statusCode = 200;
        res.headers = { "content-type": url === sheet ? "text/css" : "font/woff2" };
        callback(res); res.end(url === sheet ? `@font-face{src:url(${font})}` : "font");
      });
      req.destroy = err => req.emit("error", err);
      return req;
    } });
    const i = input(), blocked = [];
    i.url = server.url; i.blockedUrls = () => blocked; i.revisionUnchanged = server.revisionUnchanged;
    for (const tile of ["desktop", "phone"]) i.pages[tile].loadURL = async url => {
      expect(await (await fetch(url)).text()).toContain(sheet);
      const on = f.events[tile];
      on["Network.requestWillBeSent"]({ requestId: "sheet", type: "Stylesheet", request: { url: sheet } });
      if (!fonts.allowed(sheet) || (await fonts.handle(new Request(sheet))).status !== 200) {
        blocked.push(sheet);
        on["Network.loadingFailed"]({ requestId: "sheet", type: "Stylesheet", errorText: "net::ERR_BLOCKED_BY_CLIENT" });
      }
      on["Runtime.exceptionThrown"]({ exceptionDetails: { url, text: "Error: real page failure" } });
    };
    const result = await runHiddenVerify(i).done;
    expect(result.errorCode).toBeUndefined();
    expect(f.observations).toEqual(expect.arrayContaining(["phone:scroll", "phone:menu", "phone:details"]));
    expect(result.notChecked.some(reason => /blocked in the check/.test(reason))).toBe(false);
    expect(result.issues).toEqual([expect.objectContaining({ rule: "page error", measured: "Error: real page failure; reload the page" })]);
    expect((await fonts.handle(new Request(font))).status).toBe(200);
    for (const url of ["https://outside.invalid/style.css", "https://fonts.googleapis.com/css2?family=Other", "https://fonts.gstatic.com/s/other.woff2"]) {
      expect(fonts.allowed(url)).toBe(false);
      expect((await fonts.handle(new Request(url))).status).toBe(403);
    }
    expect(requests.map(row => row.url)).toEqual([sheet, font]);
    expect(requests.every(row => Object.keys(row.options.headers).length === 0)).toBe(true);
  } finally { fonts?.close(); await server?.close(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); }
});

it.each([false, true])("keeps page visibility identical before load with recording=%s", async recording => {
  const i = input();
  if (recording) i.frame = vi.fn();
  for (const tile of ["desktop", "phone"]) i.pages[tile].loadURL = async () => {
    expect(f.calls.find(call => call.tile === tile && call.method === "Emulation.setFocusEmulationEnabled")).toMatchObject({ params: { enabled: true } });
  };
  expect((await runHiddenVerify(i).done).errorCode).toBeUndefined();
  expect(f.calls.filter(call => call.method === "Emulation.setFocusEmulationEnabled")).toHaveLength(2);
  expect(f.commands).not.toContain("Page.bringToFront");
});

it.each([true, false])("keeps runtime errors reliable with a blocked socket from the Vite client=%s", async hmr => {
  const i = input(), socket = "ws://127.0.0.1:1234/?token=dev";
  i.blockedUrls = () => [socket];
  for (const tile of ["desktop", "phone"]) i.pages[tile].loadURL = async url => {
    const on = f.events[tile];
    on["Network.webSocketCreated"]?.({ requestId: "socket", url: socket, initiator: { type: "script", stack: { callFrames: [{ url: new URL(hmr ? "/@vite/client" : "/app.js", url).href }] } } });
    on["Runtime.exceptionThrown"]({ exceptionDetails: { url, text: "Error: real page failure" } });
  };
  const result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  expect(result.issues.filter(row => row.rule === "page error")).toHaveLength(hmr ? 1 : 0);
  expect(result.notChecked.some(reason => /requests to .*blocked/.test(reason))).toBe(!hmr);
});

it("finishes at full speed without timed show work or input", async () => {
  vi.useFakeTimers();
  const i = input(), result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  expect(result.durationMs).toBe(0);
  expect(result.notChecked).toContain("form delivery");
  expect(f.commands.some(c => c.startsWith("Input."))).toBe(false);
  expect(i.emit.mock.calls.map(([event]) => event.kind)).toEqual(["start", "part", "part", "checks", "part", "end"]);
  expect(result.counts).toEqual({ planned: 1, completed: 1, passed: 1, failed: 0, blocked: 0, notRun: 0 });
});

it("contains independent failures on both tiles and continues remaining rules", async () => {
  f.failures.add("desktop:errors"); f.failures.add("phone:menu");
  const result = await runHiddenVerify(input()).done;
  expect(result.errorCode).toBeUndefined();
  expect(result.notChecked).toEqual(expect.arrayContaining(["page errors (desktop)", "phone menu (phone)"]));
  expect(result.counts).toMatchObject({ completed: 1, blocked: 0, notRun: 0 });
  expect(f.observations).toContain("phone:copy");
});

it("reports a blocked local image as unchecked while retaining genuine broken images", async () => {
  const blocked = "http://127.0.0.1:1234/slow.png";
  f.values.set("errors", { images: [{ where: "img#slow", src: blocked, broken: true }, { where: "img#missing", src: "http://127.0.0.1:1234/missing.png", broken: true }] });
  const i = input(); i.blockedUrls = () => [blocked];
  const result = await runHiddenVerify(i).done;
  expect(result.issues.filter(row => row.rule === "broken image").map(row => row.where)).toEqual(["img#missing"]);
  expect(result.notChecked).toContain("images blocked in the check");
});

it("counts actual per-element trials, carries boxes and records every detail check", async () => {
  f.values.set("copy", { texts: [{ where: "p#unfinished", text: "undefined NaN", box: [1, 2, 30, 40], scrollY: 0 }] });
  f.values.set("details", { rows: [{ where: "button", rule: "tap size", measured: "20 x 20", bad: true, box: [5, 6, 20, 20], scrollY: 0 }] });
  const i = input(), result = await runHiddenVerify(i).done;
  expect(result.counts).toEqual({ planned: 13, completed: 13, passed: 7, failed: 6, blocked: 0, notRun: 0 });
  expect(result.issues).toHaveLength(2);
  expect(result.issues[0].box).toEqual([1, 2, 30, 40]);
  expect(result.details).toHaveLength(1);
  const events = i.emit.mock.calls.map(([event]) => event), checks = events.flatMap(event => event.checks ?? []);
  expect(checks).toHaveLength(result.counts.completed);
  expect(checks.filter(row => row.detail && row.result === "issue")).toHaveLength(2);
  expect(events.filter(event => event.kind === "part").map(event => event.part)).toEqual(["loads", "links", "phone"]);
});

it("reports a short label wrapped onto two lines at its box", async () => {
  f.values.set("wraps", { rows: [{ where: "button#out", text: "Sign Out", length: 8, words: 2, lines: 2, control: true, split: "", box: [283, 233, 48, 44], scrollY: 0 }] });
  const result = await runHiddenVerify(input()).done;
  expect(result.issues.filter(row => row.rule === "label wraps")).toEqual(expect.arrayContaining([expect.objectContaining({ checker: "FIT", where: "button#out", measured: '"Sign Out" on 2 lines; keep the label on one line', box: [283, 233, 48, 44] })]));
});

it("counts problems past the 40-row cap with the server's problem rule", async () => {
  f.values.set("copy", { texts: [{ where: "p#unfinished", text: "undefined NaN", box: [1, 2, 30, 40], scrollY: 0 }] });
  f.values.set("wraps", { rows: Array.from({ length: 45 }, (_, i) => ({ where: `button#b${i}`, text: "Sign Out", length: 8, words: 2, lines: 2, control: true, split: "", box: [283, 233 + i, 48, 44], scrollY: 0 })) });
  const result = await runHiddenVerify(input()).done;
  expect(result.issues).toHaveLength(40);
  expect(result.issueTotal).toBeGreaterThanOrEqual(47);
  expect(result.problemTotal).toBe(2);
});

it("tallies done and planned per checker and tile on the existing progress calls", async () => {
  f.values.set("copy", { texts: [{ where: "p#unfinished", text: "undefined NaN", box: [1, 2, 30, 40], scrollY: 0 }] });
  const i = input(), result = await runHiddenVerify(i).done;
  const calls = i.progress.mock.calls.map(([counts]) => counts), by = calls.at(-1).by;
  expect(calls).toHaveLength(result.counts.completed);
  expect(calls.some(counts => counts.by.TEXT_A?.desktop?.[0] < counts.by.TEXT_A?.desktop?.[1])).toBe(true);
  expect(by.TEXT_A).toEqual({ desktop: [5, 5], phone: [5, 5] });
  expect(Object.values(by).flatMap(Object.values).reduce((n, [done, planned]) => { expect(done).toBe(planned); return n + done; }, 0)).toBe(result.counts.completed);
  expect(result.counts.by).toBeUndefined();
});

it("emits actual click targets through CDP without native window input", async () => {
  f.targets = [{ index: 0, where: "button#menu", key: "menu" }];
  const i = input(); await runHiddenVerify(i).done;
  expect(f.commands.filter(command => command === "Input.dispatchMouseEvent")).toHaveLength(4);
  expect(i.emit.mock.calls.map(([event]) => event).filter(event => event.kind === "point")).toEqual(expect.arrayContaining([expect.objectContaining({ inp: expect.objectContaining({ type: "click", x: 20, y: 30 }), scrollY: 40 })]));
});

it.each(["menu", "signup"])("reports page errors thrown by a recorded %s click", async key => {
  f.targets = [{ index: 0, where: `button#${key}`, key }];
  f.onClick = on => on["Runtime.exceptionThrown"]({ exceptionDetails: { url: "http://127.0.0.1:1234/index.html", lineNumber: 8, exception: { description: "Error: click failed" } } });
  const i = input(), result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  expect(result.issues).toEqual([{ checker: "PAGE_ERRORS", tile: "desktop", rule: "page error", where: "/index.html:9", measured: "Error: click failed; reload the page" }]);
  expect(result.counts.failed).toBe(2);
  expect(i.emit.mock.calls.flatMap(([event]) => event.checks ?? []).filter(row => row.checker === "PAGE_ERRORS")).toEqual([
    expect.objectContaining({ tile: "desktop", result: "issue", where: "/index.html:9" }),
    expect.objectContaining({ tile: "phone", result: "issue", where: "/index.html:9" }),
  ]);
});

it.each([false, true])("reports failed local loads after clicks with aborted=%s", async aborted => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
  f.targets = [{ index: 0, where: "button#signup", key: "signup" }];
  f.onClick = on => {
    on["Network.requestWillBeSent"]({ requestId: "click", type: "Script", request: { url: "http://127.0.0.1:1234/missing.js" } });
    if (aborted) on["Network.loadingFailed"]({ requestId: "click", type: "Script", errorText: "net::ERR_ABORTED" });
    else on["Network.responseReceived"]({ type: "Script", response: { url: "http://127.0.0.1:1234/missing.js", status: 404 } });
  };
  const result = await runHiddenVerify(input()).done;
  fetch.mockRestore();
  expect(result.issues).toEqual([{ checker: "PAGE_ERRORS", tile: "desktop", rule: "page error", where: "/missing.js", measured: "HTTP 404; reload the page" }]);
  expect(result.counts.failed).toBe(2);
});

it("keeps clean clicks free of issues and avoids recounting load errors", async () => {
  f.targets = [{ index: 0, where: "button#signup", key: "signup" }];
  const clean = await runHiddenVerify(input()).done;
  expect(clean.issues).toEqual([]);
  expect(clean.counts.failed).toBe(0);
  const i = input();
  for (const tile of ["desktop", "phone"]) i.pages[tile].loadURL = async () => {
    f.events[tile]["Runtime.exceptionThrown"]({ exceptionDetails: { text: "Error: load failed" } });
  };
  const result = await runHiddenVerify(i).done;
  expect(result.issues).toHaveLength(1);
  expect(result.counts.failed).toBe(2);
});

it("keeps click errors unchecked behind a blocked script and ignores remote failures", async () => {
  f.targets = [{ index: 0, where: "button#signup", key: "signup" }];
  f.onClick = on => {
    on["Network.requestWillBeSent"]({ requestId: "remote", type: "Script", request: { url: "https://cdn.example.org/app.js" } });
    on["Network.loadingFailed"]({ requestId: "remote", type: "Script", errorText: "net::ERR_BLOCKED_BY_CLIENT" });
    on["Runtime.exceptionThrown"]({ exceptionDetails: { text: "ReferenceError: app is not defined" } });
  };
  const result = await runHiddenVerify(input()).done;
  expect(result.issues).toEqual([]);
  expect(result.notChecked).toContain("scripts (code from cdn.example.org is blocked in the check)");
});

it.each([false, true])("opens the probe guard for recorded clicks and restores it after input failure=%s", async failInput => {
  f.targets = [{ index: 0, where: "button#signup", key: "signup" }];
  f.failInput = failInput;
  const handlers = [];
  for (const tile of ["desktop", "phone"]) {
    const window = new Window(), handler = vi.fn();
    window.document.body.innerHTML = '<button id="signup">Sign up</button>';
    window.eval(readFileSync(new URL("./verify/probe.js", import.meta.url), "utf8"));
    window.document.querySelector("button").addEventListener("click", handler);
    window.document.querySelector("button").click();
    expect(handler).not.toHaveBeenCalled();
    f.windows.set(tile, window); handlers.push(handler);
  }
  const i = input(); i.frame = vi.fn();
  const result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  for (const handler of handlers) expect(handler).toHaveBeenCalledTimes(failInput ? 0 : 1);
  for (const window of f.windows.values()) window.document.querySelector("button").click();
  for (const handler of handlers) expect(handler).toHaveBeenCalledTimes(failInput ? 0 : 1);
  if (failInput) expect(result.notChecked).toEqual(expect.arrayContaining(["visible interactions (desktop)", "visible interactions (phone)"]));
});

it("counts placeholder text and link destination as separate real trials", async () => {
  f.values.set("copy", { texts: [{ where: "a#mail", text: "Join", href: "mailto:join@example.com" }] });
  const i = input(), result = await runHiddenVerify(i).done;
  expect(result.counts).toMatchObject({ planned: 13, completed: 13, passed: 11, failed: 2 });
  expect(result.issues).toHaveLength(1);
  const checks = i.emit.mock.calls.flatMap(([event]) => event.checks ?? []).filter(row => row.rule === "placeholder contact");
  expect(checks.map(row => row.result)).toEqual(["ok", "issue", "ok", "issue"]);
});

it("keeps isolation, crash, cancellation and revision failures fatal", async () => {
  const i = input(); i.aborter.abort();
  expect((await runHiddenVerify(i).done).errorCode).toBe("cancelled");
  const changed = input(); changed.revisionUnchanged.mockResolvedValue(false);
  expect((await runHiddenVerify(changed).done).errorCode).toBe("site-changed");
  const crashed = input(); crashed.pages.desktop.loadURL = async () => crashed.pages.desktop.emit("render-process-gone");
  expect((await runHiddenVerify(crashed).done).errorCode).toBe("page-failed");
});

it("enforces the 60 second deadline on a hung page", async () => {
  vi.useFakeTimers();
  const i = input(); i.pages.desktop.loadURL = () => new Promise(() => {});
  const run = runHiddenVerify(i);
  await vi.advanceTimersByTimeAsync(60000);
  expect((await run.done).errorCode).toBe("timeout");
});

it("confirms an aborted local stylesheet and leaves scripts and phone layout unchecked behind a blocked CDN", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
  const i = input();
  for (const tile of ["desktop", "phone"]) i.pages[tile].loadURL = async () => {
    const on = f.events[tile];
    on["Network.requestWillBeSent"]({ requestId: "1", type: "Stylesheet", request: { url: "http://127.0.0.1:1234/missing.css" } });
    on["Network.loadingFailed"]({ requestId: "1", type: "Stylesheet", errorText: "net::ERR_ABORTED" });
    on["Network.requestWillBeSent"]({ requestId: "2", type: "Script", request: { url: "https://cdn.tailwindcss.com/" } });
    on["Network.loadingFailed"]({ requestId: "2", type: "Script", errorText: "net::ERR_BLOCKED_BY_CLIENT" });
    on["Runtime.exceptionThrown"]({ exceptionDetails: { url: "http://127.0.0.1:1234/index.html", lineNumber: 2, exception: { description: "ReferenceError: tailwind is not defined" } } });
  };
  const result = await runHiddenVerify(i).done;
  fetch.mockRestore();
  expect(result.issues.map(x => [x.where, x.measured])).toEqual([["/missing.css", "HTTP 404; reload the page"]]);
  expect(result.notChecked).toEqual(expect.arrayContaining(["scripts (code from cdn.tailwindcss.com is blocked in the check)", "phone layout (styles from cdn.tailwindcss.com are blocked in the check)"]));
  expect(f.observations).not.toContain("phone:scroll");
  expect(f.observations).not.toContain("phone:wraps");
});

it("records a picture of every new scroll stop before moving on, even on a fast run", async () => {
  f.values.set("copy", { texts: [{ where: "p#far", text: "undefined", box: [1, 900, 30, 40], scrollY: 0 }], viewport: { y: 0, height: 720, maxScroll: 2000 } });
  const i = input(), order = [];
  for (const page of Object.values(i.pages)) page.capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) }));
  i.frame = () => order.push("frame");
  i.emit.mockImplementation(event => order.push(event.kind));
  const result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  expect(order.filter(kind => kind === "scroll").length).toBeGreaterThan(0);
  expect(order[order.indexOf("scroll") + 1]).toBe("frame");
  expect(order.indexOf("frame")).toBeLessThan(order.indexOf("checks"));
});

it("pictures content that appears after the opening shot before checking it", async () => {
  f.values.set("copy", { texts: [{ where: "p#card", text: "Ready", box: [1, 100, 30, 40], scrollY: 0 }], viewport: { y: 0, height: 720, maxScroll: 0 } });
  const i = input(), pictures = {}, atCheck = {};
  for (const tile of ["desktop", "phone"]) {
    i.pages[tile].capturePage = async () => {
      const filled = f.observations.some(row => row.startsWith(tile));
      return { getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, filled ? 1 : 0, 255, 217]) }) };
    };
  }
  i.frame = ({ tile, data }) => { pictures[tile] = Buffer.from(data, "base64")[2]; };
  i.emit.mockImplementation(event => { if (event.kind === "checks") atCheck[event.checks[0].tile] ??= pictures[event.checks[0].tile]; });
  expect((await runHiddenVerify(i).done).errorCode).toBeUndefined();
  expect(atCheck).toEqual({ desktop: 1, phone: 1 });
});

it("points at where content moved to when it moves between measuring and the picture", async () => {
  // A banner finishes loading after the image was measured and grows from 150 to 370 px, pushing the image down.
  const grown = tile => f.observations.includes(`${tile}:errors`), top = tile => grown(tile) ? 370 : 150;
  f.values.set("errors", { images: [{ where: "img#photo", src: "http://127.0.0.1:1234/photo.png", pending: false, broken: false, box: [70, 150, 144, 64], scrollY: 0, at: [70, 150] }], viewport: { y: 0, height: 720, maxScroll: 0 } });
  f.remeasure = (tile, wheres) => ({ at: wheres.map(where => where === "img#photo" ? [70, top(tile)] : null), maxScroll: 0 });
  const i = input(), pictures = {}, atCheck = {};
  for (const tile of ["desktop", "phone"]) {
    i.pages[tile].capturePage = async () => {
      const shown = top(tile) / 10;
      return { getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, shown, 255, 217]) }) };
    };
  }
  i.frame = ({ tile, data }) => { pictures[tile] = Buffer.from(data, "base64")[2] * 10; };
  i.emit.mockImplementation(event => {
    if (event.kind !== "checks") return;
    for (const row of event.checks) if (row.where === "img#photo") atCheck[row.tile] ??= { picture: pictures[row.tile], cursor: row.box[1] };
  });
  expect((await runHiddenVerify(i).done).errorCode).toBeUndefined();
  expect(atCheck).toEqual({ desktop: { picture: 370, cursor: 370 }, phone: { picture: 370, cursor: 370 } });
});

it("keeps the measured box when a carousel hides that image before the picture", async () => {
  // The measured slide is hidden with display:none and the next slide shows in the same slot; a hidden element has an empty box.
  f.values.set("errors", { images: [{ where: "img#first", src: "http://127.0.0.1:1234/first.png", pending: false, broken: false, box: [70, 150, 144, 64], scrollY: 0, at: [70, 150] }], viewport: { y: 0, height: 720, maxScroll: 0 } });
  f.remeasure = async (tile, wheres, expression) => {
    const window = new Window();
    f.windows.set(tile, window);
    window.document.body.innerHTML = '<img id="first" style="display:none"><img id="next">';
    window.HTMLElement.prototype.getBoundingClientRect = function () { return this.style.display === "none" ? new window.DOMRect(0, 0, 0, 0) : new window.DOMRect(70, 150, 144, 64); };
    return window.eval(expression);
  };
  const i = input(), atCheck = {};
  i.emit.mockImplementation(event => {
    if (event.kind !== "checks") return;
    for (const row of event.checks) if (row.where === "img#first") atCheck[row.tile] ??= row.box;
  });
  expect((await runHiddenVerify(i).done).errorCode).toBeUndefined();
  expect(atCheck).toEqual({ desktop: [70, 150, 144, 64], phone: [70, 150, 144, 64] });
});

// Runs the real opening script against animations that only end when something ends them; next() is what the page does on each drawn frame.
function animatedPage(tile, animations, next = () => {}) {
  const page = f.pages[tile] = { animations, frames: 0, runs: 0, run(expression) {
    page.runs++;
    const document = { images: [], getAnimations: () => page.animations.filter(a => a.playState === "running") };
    const draw = resolve => { page.frames++; queueMicrotask(() => { next(page); resolve(); }); };
    return new Function("document", "requestAnimationFrame", "innerHeight", `return ${expression}`)(document, draw, 720);
  } };
  return page;
}
const animation = (endTime, onEnd = () => {}) => {
  const a = { playState: "running", effect: { getComputedTiming: () => ({ endTime }) }, finish: vi.fn(() => { a.playState = "finished"; onEnd(); }) };
  return a;
};
// A picture's third byte says whether every animation with an end had ended.
function filmed(i) {
  const pictures = { desktop: [], phone: [] };
  const over = tile => f.pages[tile].animations.every(a => a.playState === "finished" || a.effect.getComputedTiming().endTime === Infinity);
  for (const tile of ["desktop", "phone"]) i.pages[tile].capturePage = async () => {
    const shown = over(tile) ? 1 : 0;
    return { getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, shown, 255, 217]) }) };
  };
  i.frame = ({ tile, data }) => pictures[tile].push(Buffer.from(data, "base64")[2]);
  return pictures;
}

it("pictures and measures a page that fades in once its opening is over", async () => {
  const text = top => ({ texts: [{ where: "button#start", text: "Start", box: [60, top, 135, 72], scrollY: 0 }], viewport: { y: 0, height: 720, maxScroll: 0 } });
  f.values.set("copy", text(208));
  const spins = [], i = input(), pictures = filmed(i), boxes = {};
  let rising = 2;
  for (const tile of ["desktop", "phone"]) {
    const spin = animation(Infinity);
    spins.push(spin);
    animatedPage(tile, [animation(1200), animation(2080, () => { if (!--rising) f.values.set("copy", text(128)); }), spin]);
  }
  i.emit.mockImplementation(event => { for (const row of event.checks ?? []) if (row.where === "button#start") boxes[row.tile] ??= row.box[1]; });
  expect((await runHiddenVerify(i).done).errorCode).toBeUndefined();
  expect(pictures.desktop.length).toBeGreaterThan(1);
  expect([...new Set([...pictures.desktop, ...pictures.phone])]).toEqual([1]);
  expect(boxes).toEqual({ desktop: 128, phone: 128 });
  for (const spin of spins) expect(spin.finish).not.toHaveBeenCalled();
});

it("leaves a page's own clock alone, also when little of it is left", async () => {
  const clocks = [], i = input();
  filmed(i);
  for (const tile of ["desktop", "phone"]) {
    const clock = Object.assign(animation(6000), { currentTime: 2000 });
    clocks.push(clock);
    animatedPage(tile, [clock]);
  }
  expect((await runHiddenVerify(i).done).errorCode).toBeUndefined();
  for (const clock of clocks) expect(clock.finish).not.toHaveBeenCalled();
});

it("pictures what a scroll stop reveals at its end and points at where it ends up", async () => {
  f.values.set("copy", { texts: [{ where: "p#far", text: "undefined", box: [1, 960, 30, 40], scrollY: 0, at: [1, 960] }], viewport: { y: 0, height: 720, maxScroll: 2000 } });
  const i = input(), pictures = filmed(i), revealed = new Set();
  for (const tile of ["desktop", "phone"]) {
    let due = false;
    const page = animatedPage(tile, [], () => { if (due) { due = false; page.animations.push(animation(800, () => revealed.add(tile))); } });
    page.scrolled = () => { due = true; };
  }
  f.remeasure = (tile, wheres) => ({ at: wheres.map(() => [1, revealed.has(tile) ? 900 : 960]), maxScroll: 2000 });
  const result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  expect([...revealed].sort()).toEqual(["desktop", "phone"]);
  expect([...new Set([...pictures.desktop, ...pictures.phone])]).toEqual([1]);
  expect(result.issues.map(row => row.scrollY + row.box[1])).toEqual([900]);
});

it.each(["always starts another", "cannot be ended", "never draws"])("ends the check normally on a page whose animation %s", async kind => {
  f.values.set("copy", { texts: [{ where: "p#card", text: "Ready", box: [1, 100, 30, 40], scrollY: 0 }], viewport: { y: 0, height: 720, maxScroll: 0 } });
  const i = input();
  filmed(i);
  for (const tile of ["desktop", "phone"]) {
    if (kind === "never draws") { f.pages[tile] = { runs: 0, animations: [], async run() { this.runs++; throw new Error("CDP timeout: Runtime.evaluate"); } }; continue; }
    const page = animatedPage(tile, []);
    const again = () => page.animations.push(kind === "cannot be ended" ? Object.assign(animation(3000), { finish() { throw new Error("InvalidStateError"); } }) : animation(2000, again));
    again();
  }
  const result = await runHiddenVerify(i).done;
  expect(result.errorCode).toBeUndefined();
  expect(result.issues).toEqual([]);
  expect(result.notChecked).toEqual(["form delivery"]);
  for (const page of Object.values(f.pages)) {
    if (kind === "never draws") expect(page.runs).toBe(1);
    else expect(page.frames).toBeLessThanOrEqual(page.runs * 8);
  }
});

it("checks every rule in one pass down the page, so the live view never climbs back up", async () => {
  const viewport = { y: 0, height: 720, maxScroll: 4_000 };
  f.values.set("copy", { texts: [{ where: "p#a", text: "Hello", box: [1, 100, 30, 40], scrollY: 0 }, { where: "p#b", text: "undefined", box: [1, 1_500, 30, 40], scrollY: 0 }, { where: "p#c", text: "Bye", box: [1, 3_000, 30, 40], scrollY: 0 }], viewport });
  f.values.set("details", { rows: [{ where: "a#x", rule: "tap size", measured: "48 x 48", bad: false, box: [5, 50, 48, 48], scrollY: 0 }, { where: "a#y", rule: "tap size", measured: "20 x 20", bad: true, box: [5, 1_600, 20, 20], scrollY: 0 }, { where: "a#z", rule: "tap size", measured: "48 x 48", bad: false, box: [5, 3_100, 48, 48], scrollY: 0 }], viewport });
  f.values.set("wraps", { rows: [{ where: "button#out", text: "Sign Out", length: 8, words: 2, lines: 2, control: true, split: "", box: [283, 2_900, 48, 44], scrollY: 0 }], viewport });
  const i = input(), result = await runHiddenVerify(i).done;
  const found = rows => rows.map(row => [row.tile, row.checker, row.where, row.box, row.scrollY + row.box[1]]).sort();
  expect(found(result.issues)).toEqual([["desktop", "FIT", "button#out", [283, 500, 48, 44], 2_900], ["desktop", "TEXT_A", "p#b", [1, 300, 30, 40], 1_500]]);
  expect(found(result.details)).toEqual([["phone", "FIT", "a#y", [5, 400, 20, 20], 1_600]]);
  for (const tile of ["desktop", "phone"]) {
    const ys = i.emit.mock.calls.map(([event]) => event).filter(event => event.kind === "scroll" && event.tile === tile).map(event => event.y);
    expect(ys.length).toBeGreaterThan(1);
    expect(ys.filter((y, k) => k && y < ys[k - 1])).toEqual([]);
  }
});

it("scrolls to rules below the bounds first seen when the page has grown since", async () => {
  f.values.set("copy", { texts: [{ where: "p#far", text: "undefined", box: [1, 3_000, 30, 40], scrollY: 0 }], viewport: { y: 0, height: 720, maxScroll: 700 } });
  f.viewport = { y: 0, height: 720, maxScroll: 4_000 };
  const result = await runHiddenVerify(input()).done;
  expect(result.issues.map(row => row.box[1])).toEqual([600]);
});

it("keeps checking other rules when one stop fails to scroll", async () => {
  const viewport = { y: 0, height: 720, maxScroll: 4_000 };
  f.values.set("copy", { texts: [{ where: "p#a", text: "undefined", box: [1, 1_500, 30, 40], scrollY: 0 }], viewport });
  f.values.set("wraps", { rows: [{ where: "button#out", text: "Sign Out", length: 8, words: 2, lines: 2, control: true, split: "", box: [283, 2_900, 48, 44], scrollY: 0 }], viewport });
  f.scrollFails = 1;
  const result = await runHiddenVerify(input()).done;
  expect(result.errorCode).toBeUndefined();
  expect(result.notChecked.filter(reason => /\(desktop\)$/.test(reason))).toHaveLength(1);
  expect(result.issues.filter(row => row.checker === "FIT" && row.tile === "desktop").map(row => row.box[1])).toEqual([500]);
});

it("does not let a hung capture fail the run", async () => {
  vi.useFakeTimers();
  const i = input();
  for (const page of Object.values(i.pages)) page.capturePage = () => new Promise(() => {});
  i.frame = () => {};
  const run = runHiddenVerify(i);
  await vi.advanceTimersByTimeAsync(10000);
  expect((await run.done).errorCode).toBeUndefined();
});
