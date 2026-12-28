// Two made-up pages that move on by themselves when a CSS time bar has run out (animationend).
// quiz: question 1 has 20 s, then "Time is up". slides: every slide stays 6 s, then the next one, round and round.
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ kind: "", tiles: {} }));
vi.mock("./verify-cdp.mjs", () => ({ attach: page => {
  const t = f.tiles[page.tile] = { screen: 0, bar: null, due: [] };
  const seconds = f.kind === "quiz" ? 20 : 6;
  const bar = () => {
    const own = { playState: "running", effect: { getComputedTiming: () => ({ endTime: seconds * 1000 }) }, finish() {
      if (own.playState !== "running") return;
      own.playState = "finished";
      t.due.push(() => { t.screen = f.kind === "quiz" ? 1 : (t.screen + 1) % 3; t.bar = f.kind === "quiz" ? null : bar(); }); // animationend: told with the next drawn frame
    } };
    return own;
  };
  t.bar = bar();
  // The page's own time: the bar of a page nobody pushes runs out after its seconds.
  t.clock = setTimeout(() => t.bar?.finish(), seconds * 1000); t.clock.unref();
  const draw = callback => setTimeout(() => { for (const tell of t.due.splice(0)) tell(); callback(); }, 16);
  return {
    async send() {}, on: () => () => {}, close() { clearTimeout(t.clock); },
    async ev(expression) {
      if (expression.startsWith("(async fresh")) return new Function("document", "requestAnimationFrame", "innerHeight", `return ${expression}`)({ images: [], getAnimations: () => t.bar?.playState === "running" ? [t.bar] : [] }, draw, 720);
      if (expression.includes("document.fonts")) return true;
      if (expression.includes("!!document.querySelector")) return false;
      if (expression.includes("const { all, visible, where }")) return [];
      if (expression.startsWith("((wheres, locate)")) return null;
      if (expression.startsWith("({ height: innerHeight")) return { y: 0, height: 720, maxScroll: 0 };
      if (expression.includes("const rows = [], range") || expression.includes("const rows = [], nodes")) return { rows: [] };
      if (expression.includes('all("img[src]')) return { images: [] };
      if (expression.includes('all("a[href]").filter(visible)')) return { links: [] };
      if (expression.includes("scrollWidth")) return { width: 392, scrollWidth: 392 };
      if (expression.includes("const controls")) return { links: [], menu: false };
      const text = f.kind === "quiz" ? ["Question 1 of undefined", "Time is up"][t.screen] : `Slide ${t.screen + 1}: undefined`;
      return { texts: [{ where: `h2#screen-${t.screen}`, text, box: [40, 100, 400, 40], scrollY: 0 }], viewport: { y: 0, height: 720, maxScroll: 0 } };
    },
  };
} }));
import { runHiddenVerify } from "./verify-hidden.mjs";

async function check(kind) {
  f.kind = kind;
  const pictures = {}, atRing = {};
  const pages = Object.fromEntries(["desktop", "phone"].map(tile => [tile, Object.assign(new EventEmitter(), {
    tile, loadURL: async () => {},
    capturePage: async () => { const data = Buffer.from([255, 216, f.tiles[tile].screen, 255, 217]); return { getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => data }) }; },
  })]));
  const result = await runHiddenVerify({
    runId: "run-123456", site: "index.html", url: "http://127.0.0.1:1234/index.html", pages, hidden: true, signal: new AbortController().signal, progress() {}, blockedUrls: () => [], revisionUnchanged: async () => true,
    frame: ({ tile, data }) => { pictures[tile] = Buffer.from(data, "base64")[2]; },
    emit: event => { for (const row of event.checks ?? []) if (row.result === "issue") atRing[row.tile] = { problem: row.where, picture: `h2#screen-${pictures[row.tile]}` }; },
  }).done;
  expect(result.errorCode).toBeUndefined();
  return { result, atRing };
}

it("finds the broken text on the first question of a quiz with a time bar", async () => {
  const { result } = await check("quiz");
  expect(result.issues.map(row => [row.where, row.measured])).toEqual([["h2#screen-0", expect.stringContaining("undefined")]]);
});

it("rings the problem of a slide on the picture of that slide", async () => {
  const { atRing } = await check("slides");
  expect(Object.keys(atRing)).toContain("desktop");
  for (const { problem, picture } of Object.values(atRing)) expect(picture).toBe(problem);
});
