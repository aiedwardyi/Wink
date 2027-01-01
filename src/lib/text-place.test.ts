import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { expect, it, onTestFinished, vi } from "vitest";

import { paint, PLAYWRIGHT } from "@/components/paint.test-dom";
import { followLines, putPlace, type readPlace, type TextPlace } from "./text-place";

const lines = (count: number, name = "line") => Array.from({ length: count }, (_, at) => `${name} ${at}`);

it.each([
  ["lines before and after it", [...lines(4, "new"), ...lines(50), "end"], 20, 24],
  ["lines taken away above it", lines(50).slice(7), 20, 13],
  ["changes on both sides", ["top", ...lines(50).toSpliced(40, 2, "x", "y", "z"), "end"], 20, 21],
  ["its own words changed", ["top", ...lines(50).with(20, "other words"), "end"], 20, 21],
  ["everything else new", lines(9, "new"), 20, 8],
])("follows a line through %s", (_, after, from, to) => {
  expect(followLines(lines(50), after)(from)).toBe(to);
});

it("tells twins apart by the lines around them", () => {
  const block = (name: string) => [`# ${name}`, "", "yes", ""];
  const before = ["a", "b", "c"].flatMap(block);
  expect(followLines(before, ["start", ...["new", "a", "b", "b2", "c"].flatMap(block), "end"])(6)).toBe(11);
});

it("follows a line of a long rewritten file without a wait", () => {
  const before = Array.from({ length: 60_000 }, (_, at) => (at % 3 ? `row ${at}` : ""));
  const began = performance.now();
  followLines(before, Array.from({ length: 60_000 }, (_, at) => (at % 3 ? `other ${at}` : "")))(40_000);
  expect(performance.now() - began).toBeLessThan(1000);
});

const LINE = "// A pinch of coriander improves the coriander soup.";
const around = (line: string) => [...lines(40), line, ...lines(40, "below")].join("\n");

it.each([
  ["put in before it", LINE.replace("pinch", "small pinch"), "coriander"],
  ["put in right in front", LINE.replace("coriander", "cold coriander"), "coriander"],
  ["put in behind it", LINE.replace("coriander", "coriander, ground,"), "coriander"],
  ["more letters inside it", LINE.replace("coriander", "cori-and-ander"), "cori-and-ander"],
  ["another word in its place", LINE.replace("coriander", "basil"), ""],
  ["both sides of the line", LINE.replace("A pinch", "Two pinches").replace("soup", "stew"), "coriander"],
  ["another line with the word", "Use coriander, it is fresh.", "coriander"],
  ["another line without it", "Use cumin or pepper.", ""],
  ["new lines above it too", `new\nnewer\n${LINE.replace("pinch", "small pinch")}`, "coriander"],
])("keeps the marked word with %s", (_, line, words) => {
  vi.stubGlobal("Text", class { constructor(readonly data: string) {} get length() { return this.data.length; } });
  let marked = "";
  const now = around(line);
  vi.stubGlobal("getSelection", () => ({ isCollapsed: true, setBaseAndExtent: (_from: unknown, from: number, _to: unknown, to: number) => { marked = now.slice(to, from); } }));
  onTestFinished(() => void vi.unstubAllGlobals());
  const text = around(LINE);
  const at = text.indexOf("coriander");
  // SAFETY: at the very start of a text nothing is measured, so the box needs only its text and its scroll.
  const box = { scrollTop: 0, firstChild: new Text(now) } as unknown as HTMLElement;
  putPlace(box, { text, line: 0, offset: null, marked: [at + 9, at] });
  expect(marked).toBe(words);
});

it.each([
  ["a heading goes", "intro\nold heading\ncity 서울 now\n\nend", "intro\n\ncity 서울 later\nend", 12],
  ["a blank moves below", "intro\n\ncity 서울 now\nend", "intro\ncity 서울 later\n\nend", 11],
  ["a blank moves above", "intro\ncity 서울 now\n\nend", "intro\n\ncity 서울 later\nend", 12],
  ["the unchanged line moves past a similar one", "intro\ncity 서울 now\nend", "intro\ncity 서울 new\ncity 서울 now\nfinish", 23],
  ["two edits fit equally", "old 서울 now", "a 서울 x\nb 서울 y", null],
  ["the whole line fits twice", "city 서울 now", "city 서울 now\ncity 서울 now", null],
])("keeps only an unambiguous mark in either direction when %s", (_, text, next, at) => {
  vi.stubGlobal("Text", class { constructor(readonly data: string) {} });
  const setBaseAndExtent = vi.fn();
  vi.stubGlobal("getSelection", () => ({ isCollapsed: true, setBaseAndExtent }));
  onTestFinished(() => void vi.unstubAllGlobals());
  const node = new Text(next);
  // SAFETY: A box at the start needs no layout.
  const box = { scrollTop: 0, firstChild: node } as unknown as HTMLElement;
  const lo = text.indexOf("서울");
  for (const marked of [[lo, lo + 2], [lo + 2, lo]] as const) {
    putPlace(box, { text, line: 0, offset: null, marked: [...marked] });
  }
  expect(setBaseAndExtent.mock.calls).toEqual(at === null ? [] : [[node, at, node, at + 2], [node, at + 2, node, at]]);
});

it("keeps a single zero in the middle of a long CSV row edited at both ends", () => {
  vi.stubGlobal("Text", class { constructor(readonly data: string) {} });
  const setBaseAndExtent = vi.fn();
  vi.stubGlobal("getSelection", () => ({ isCollapsed: true, setBaseAndExtent }));
  onTestFinished(() => void vi.unstubAllGlobals());
  const text = "0,".repeat(400_000);
  const node = new Text("1" + text.slice(1, -2) + "2,");
  const box = { scrollTop: 0, firstChild: node } as unknown as HTMLElement;
  const began = performance.now();
  putPlace(box, { text, line: 0, offset: null, marked: [400_000, 400_001] });
  expect(performance.now() - began).toBeLessThan(100);
  expect(setBaseAndExtent).toHaveBeenCalledWith(node, 400_000, node, 400_001);
});

declare const readTextPlace: typeof readPlace;
declare const putTextPlace: typeof putPlace;

it.skipIf(!PLAYWRIGHT).each([["chromium", 700], ["chromium", 390], ["webkit", 390]] as const)("keeps the line at the top and the marked words while the file changes in %s at %i px", async (engine, width) => {
  const tab = await paint('<div class="show-stage" data-ready="true" style="height: 400px"><pre></pre></div>', { engine, viewport: { width, height: 500 } });
  await tab.goto("http://wink.test/");
  const code = stripTypeScriptTypes(readFileSync("src/lib/text-place.ts", "utf8")).replaceAll("export ", "");
  await tab.addScriptTag({ content: `${code}; window.readTextPlace = readPlace; window.putTextPlace = putPlace;` });
  const long = (at: number) => `${at} 봄 ${"words that wrap ".repeat(at % 7)}`;
  const text = Array.from({ length: 900 }, (_, at) => (at % 5 ? long(at) : "")).join("\r\n") + "\n";
  const seen = await tab.evaluate((text: string) => {
    const pre = document.querySelector("pre")!;
    const lines = text.split("\n");
    let place: TextPlace | undefined;
    const show = (next: string) => {
      place = readTextPlace(pre, place);
      pre.textContent = next;
      if (place) place = putTextPlace(pre, place);
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(top()))));
    };
    const top = () => {
      const node = pre.firstChild;
      if (!(node instanceof Text)) return null;
      const range = document.createRange();
      const at = node.data.indexOf("402 봄");
      if (at < 0) return null;
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      return Math.round(range.getBoundingClientRect().top - pre.getBoundingClientRect().top);
    };
    pre.textContent = text;
    pre.scrollTop = 0;
    pre.scrollTop = top()! + 9;
    const node = pre.firstChild!;
    const at = text.indexOf("404 봄");
    getSelection()!.setBaseAndExtent(node, at + 5, node, at);
    return (async () => {
      const steps = [top()];
      steps.push(await show(["new", lines[3], "", ...lines, "end"].join("\n")) as number);
      steps.push(await show(["new", ...lines.toSpliced(600, 40), "end"].join("\n")) as number);
      // a writer that empties the file first, then stops half way
      await show("");
      await show(lines.slice(0, 100).join("\n"));
      steps.push(await show(lines.slice(30).join("\n")) as number);
      return { steps, marked: String(getSelection()), backward: getSelection()!.anchorOffset > getSelection()!.focusOffset };
    })();
  }, text);
  // a box scrolls by whole pixels, a line is 19.8 high
  for (const step of seen.steps) expect(Math.abs(step! + 9)).toBeLessThanOrEqual(1);
  expect(seen).toMatchObject({ marked: "404 봄", backward: true });
});
