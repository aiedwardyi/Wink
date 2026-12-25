// Hovers the labels of a bot's page the way a person does. Layout and :hover need a real browser.
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPageKit } from "../server/page-kit.ts";

const slot = (style, text) => `<div data-row style="position:relative;height:30px;width:600px"><div class="fill c5" data-label style="position:absolute;left:20%;${style}">${text}</div></div>`;
const cell = (text) => `<div class="grid" data-row style="--min:120px;width:520px"><div class="fill c1" data-label>${text}</div><div class="fill c2">Lunch</div><div class="fill c3">Gym</div></div>`;
const table = (first) => `<table data-row style="table-layout:fixed;width:400px"><tr>${first}<td>Title</td></tr></table>`;
const badge = '<span class="fill c1" data-label style="display:inline-block">1</span>';
const long = "Design review with the whole team";

const FITS = {
  "number in a flex row": '<div class="row" data-row><input type="checkbox"><span class="fill c1" data-label>1</span><b>Title</b></div>',
  "button in a flex row": '<div class="row" data-row><button class="fill c1" data-label>Save</button><b>Title</b></div>',
  "timeline slot": slot("width:15%", "9-10 Call"),
  "grid cell": cell("Call"),
  "bar on a track": '<div data-row style="width:600px"><div class="fill c2" data-label style="width:60%">60%</div></div>',
  "bar in a chart": '<div data-row style="display:flex;align-items:flex-end;gap:6px;height:100px;width:300px"><div class="fill c1" data-label style="flex:1;height:40%">12</div><div class="fill c2" style="flex:1;height:80%">24</div></div>',
  "color swatch": '<p data-row><span class="fill c3" data-label style="display:inline-block;width:12px;height:12px;padding:0"></span> Sales</p>',
  "badge in a sentence": `<p data-row>Step ${badge} first</p>`,
  "badge in a table": table(`<td>${badge}</td>`),
};
const CUT = {
  "timeline slot": slot("width:10%", "9-10 Call with everyone"),
  "slot shorter than its text": slot("width:30%;height:14px", "9:00 Standup"),
  "grid cell": cell(long),
  "table cell": table(`<td class="fill c1" data-label>${long}</td>`),
};

// Parts the kit draws at full width, or as wide as they come.
const FOLDED = {
  "a table": "<table><tr><th>When</th><th>What</th></tr><tr><td>9:00</td><td>Standup</td></tr></table>",
  "a wide drawing": '<svg width="2000" height="40" viewBox="0 0 2000 40"><rect width="2000" height="40" /></svg>',
  "a wide canvas": '<canvas width="2000" height="40"></canvas>',
  "a grid": '<div class="grid"><div class="card">One</div><div class="card">Two</div></div>',
  "a paragraph": "<p>Some words that are long enough to fill the whole line of the fold and then go on to the next one, so the box is as wide as it can be.</p>",
};

describe.skipIf(!process.env.PLAYWRIGHT)("a page label under the mouse", () => {
  let browser, page;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  }, 60_000);
  afterAll(() => browser?.close());

  /** The label's box, the boxes beside it, and whether any of its text is hidden. */
  const look = () => page.evaluate(() => {
    const label = document.querySelector("[data-label]");
    const row = document.querySelector("[data-row]");
    const box = (part) => part.getBoundingClientRect().toJSON();
    const text = document.createRange();
    text.selectNodeContents(label);
    const [inner, outer] = [box(text), box(label)];
    const hidden = getComputedStyle(label).overflow !== "visible" && inner.width > 0 && (inner.right > outer.right || inner.bottom > outer.bottom + 1);
    return { label: outer, beside: [row, ...row.querySelectorAll("*")].filter((part) => part !== label && !label.contains(part)).map(box), hidden };
  });
  const hover = async (body) => {
    await page.mouse.move(990, 690);
    await page.setContent(withPageKit(Buffer.from(`<!doctype html><html class="wink"><body>${body}</body></html>`), new URLSearchParams()).toString());
    const rest = await look();
    await page.mouse.move(rest.label.x + Math.min(rest.label.width / 2, 20), rest.label.y + rest.label.height / 2);
    return { rest, over: await look() };
  };

  it.each(Object.entries(FITS))("keeps the box of a %s that fits, and everything beside it", async (_, body) => {
    const { rest, over } = await hover(body);
    expect(rest.hidden).toBe(false);
    expect(over).toEqual(rest);
  });

  it.each(Object.entries(CUT))("opens a cut-off %s to its full text and moves nothing beside it", async (_, body) => {
    const { rest, over } = await hover(body);
    expect(rest.hidden).toBe(true);
    expect(over.hidden).toBe(false);
    expect(over.beside).toEqual(rest.beside);
  });

  it.each(Object.entries(FOLDED))("keeps %s inside its fold, with the same gap left and right", async (_, part) => {
    await page.setContent(withPageKit(Buffer.from(`<!doctype html><html class="wink"><body><details open><summary>More</summary>${part}</details></body></html>`), new URLSearchParams()).toString());
    const gap = await page.evaluate(() => {
      const [fold, inner] = [document.querySelector("details"), document.querySelector("details > :not(summary)")].map((part) => part.getBoundingClientRect());
      return { left: Math.round(inner.left - fold.left), right: Math.round(fold.right - inner.right) };
    });
    expect(gap.right).toBe(gap.left);
    expect(gap.right).toBeGreaterThan(0);
  });
});
