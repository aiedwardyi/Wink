// Two made-up pages with one problem at the top and big photos further down.
// wheel: a small wheel turns all the time, so there is always something new to film. still: nothing moves, but the photos make a film picture too big to send (over 140 KB).
// The real check films them, the real stream and the real store keep it, the real replay plays it.
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ photoMs: 0, wheel: true, tiles: {} }));
vi.mock("./verify-cdp.mjs", () => ({ attach: page => {
  const t = f.tiles[page.tile] = { y: 0, on: {}, flying: 0, picture: () => Buffer.from([255, 216, t.y / 10, 255, 217]).toString("base64") };
  // Chromium films every drawn frame, but never has more than two on their way without an answer.
  const drawn = () => { if (t.filming && t.flying < 2) { t.flying++; t.on["Page.screencastFrame"]?.({ data: !f.wheel && t.y ? "A".repeat(200_000) : t.picture(), sessionId: 1 }); } };
  return {
    async send(method) {
      if (method === "Page.startScreencast") { t.filming = true; setTimeout(drawn, 16); if (f.wheel) t.film = setInterval(drawn, 16); }
      if (method === "Page.screencastFrameAck") t.flying--;
      if (method === "Page.stopScreencast") clearInterval(t.film);
    },
    on(name, handler) { t.on[name] = handler; return () => { delete t.on[name]; }; },
    async ev(expression) {
      if (expression.startsWith("(async fresh")) {
        const photo = { complete: true, naturalWidth: 4000, getBoundingClientRect: () => ({ top: 100, bottom: 600 }), decode: () => new Promise(resolve => setTimeout(() => { setTimeout(drawn, 16); resolve(); }, f.photoMs)) };
        const document = { getAnimations: () => [], images: t.y ? [photo] : [] };
        return new Function("document", "requestAnimationFrame", "innerHeight", `return ${expression}`)(document, draw => setTimeout(draw, 16), 720);
      }
      if (expression.includes("document.fonts")) return true;
      if (expression.includes("!!document.querySelector")) return false;
      if (expression.includes("const { all, visible, where }")) return [];
      if (expression.startsWith("((wheres, locate)")) return null;
      if (expression.startsWith("({ height: innerHeight")) return { y: 0, height: 720, maxScroll: 2000 };
      if (expression.includes("scrollTo({ top:")) { setTimeout(drawn, 16); return t.y = Number(/top: (\d+)/.exec(expression)[1]); }
      if (expression.includes("const rows = [], range") || expression.includes("const rows = [], nodes")) return { rows: [] };
      if (expression.includes('all("img[src]')) return { images: [] };
      if (expression.includes('all("a[href]").filter(visible)')) return { links: [] };
      if (expression.includes("scrollWidth")) return { width: 392, scrollWidth: 392 };
      if (expression.includes("const controls")) return { links: [], menu: false };
      return { texts: [
        { where: "p#price", text: "undefined", box: [40, 300, 200, 40], scrollY: 0 },
        { where: "p#photos", text: "Our photos", box: [40, 1000, 200, 40], scrollY: 0 },
      ], viewport: { y: 0, height: 720, maxScroll: 2000 } };
    },
    close() {},
  };
} }));
import { runHiddenVerify } from "./verify-hidden.mjs";
import { decodeChunks } from "./verify-replay.mjs";
import { createCastStream } from "./verify-stream.mjs";
import { createReplay } from "../server/verify-replay.ts";
import { readReplay } from "../src/lib/verify-replay.ts";
import { VerifyWatchShow } from "../src/lib/verify-watch-show.ts";

async function watch(photoMs, wheel) {
  Object.assign(f, { photoMs, wheel });
  const pages = Object.fromEntries(["desktop", "phone"].map(tile => [tile, Object.assign(new EventEmitter(), {
    tile, loadURL: async () => {},
    capturePage: async () => { const data = Buffer.from(f.tiles[tile].picture(), "base64"); return { getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => data }) }; },
  })]));
  const input = { runId: "run-123456", site: "index.html", entry: "index.html", url: "http://127.0.0.1:1234/index.html", pages, hidden: true, signal: new AbortController().signal, progress() {}, blockedUrls: () => [], revisionUnchanged: async () => true };
  const stream = createCastStream(input, Date.now()), kept = createReplay({ v: 1, runId: input.runId, site: input.site, page: input.entry, startedAt: Date.now(), tiles: { desktop: [1280, 720], phone: [392, 800] } });
  let end;
  const decoder = decodeChunks(value => { if (value.kind < 3) kept.add(value.raw); else end = value.value; });
  stream.open({ writeHead() {}, on() {}, once() {}, write(bytes) { decoder.push(bytes); return true; }, end() {} });
  const result = await runHiddenVerify({ ...input, frame: value => stream.frame(value), emit: event => stream.mark(event) }).done;
  expect(result.errorCode).toBeUndefined();
  stream.finish(result);
  kept.finish(end);
  const show = new VerifyWatchShow(false), seen = [];
  show.beginRun();
  for await (const value of readReplay(Uint8Array.from(kept.file()))) show.feed(value);
  const place = frame => frame.jpeg[2] * 10;
  while (show.phase !== "reel" && show.clock < 60_000) {
    show.advance(16);
    const ring = show.outlines.find(o => o.issue && o.tile === show.tile);
    if (show.phase === "play" && ring) seen.push(place(show.frame()));
  }
  return { issue: show.reelIssue(), reel: place(show.frame()), play: [...new Set(seen)] };
}

it.each([[true, 0], [true, 100], [true, 200], [true, 500], [true, 600], [false, 0], [false, 100], [false, 200], [false, 300], [false, 600]])("a problem at the top is ringed on the picture of the top: wheel=%s, photos further down take %i ms to unpack", async (wheel, photoMs) => {
  const { issue, reel, play } = await watch(photoMs, wheel);
  expect(issue).toMatchObject({ where: "p#price", scrollY: 0 });
  expect({ whenTheRingAppears: play[0], inTheProblemReel: reel }).toEqual({ whenTheRingAppears: 0, inTheProblemReel: 0 });
});
