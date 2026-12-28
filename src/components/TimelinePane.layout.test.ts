import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";

const PLAYWRIGHT = process.env.PLAYWRIGHT;
const report = "Send weekly reports on Friday";
const schedule = { key: "Schedule", picked: report, over: ["Send weekly reports on Monday"] };
const logo = {
  key: "Logo", picked: "B", picture: { path: "b.png" }, over: ["A", "C"],
  overPictures: [{ path: "a.png" }, { path: "c.png" }],
};
type MockPick = { replacedBy?: string; actual?: { text: string; at: number; who: string; asExpected?: boolean }; key: string; picked: string; over?: string[]; picture?: { path: string }; overPictures?: { path: string; caption?: string }[]; said?: string };
type Route = { request(): { url(): string }; fulfill(response: { contentType?: string; body?: string; json?: unknown }): Promise<void>; abort(): Promise<void> };

describe.skipIf(!PLAYWRIGHT)("Timeline layout in Chromium", () => {
  let script: string;
  const launch = () => createRequire(import.meta.url)(PLAYWRIGHT!).chromium.launch({ headless: true, args: ["--mute-audio"] });
  let browser: Awaited<ReturnType<typeof launch>>;
  afterAll(async () => browser?.close());
  beforeAll(async () => {
    browser = await launch();
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
        import { createRoot } from "react-dom/client";
        import { TimelinePane } from "./src/components/TimelinePane";
        import { applyLocale } from "./src/lib/i18n";
        applyLocale(navigator.language);
        createRoot(document.querySelector("main")).render(<TimelinePane botId="bot" threadId="chat" profileName="EdwardWithAnExceptionallyLongName" maximized={false} closing={false} />);
      ` },
      bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty", ".svg": "text" },
      define: { "import.meta.env": "{}", "import.meta.glob": "Object" },
    });
    script = bundle.outputFiles[0].text;
  });

  async function open(width: number, picks: MockPick[], results = true, locale = "en", frameWidth = width) {
    const phone = width <= 392;
    const page = await browser.newPage({
      viewport: { width: phone ? width : 1440, height: 844 }, hasTouch: phone, isMobile: phone, reducedMotion: "reduce", locale,
    });
    onTestFinished(() => page.close());
    const entries = picks.map((pick, i) => ({ id: `2025-11-18 0${i}:00`, files: [], tweaks: [], over: [], overPictures: [], expect: results ? "The report reaches everyone" : undefined, ...pick }));
    const css = ["ShowPane", "TimelinePane", "TimelineResults"].map(name => readFileSync(`src/components/${name}.css`, "utf8")).join("\n");
    await page.route("**/*", (route: Route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: `<!doctype html><meta name="viewport" content="width=device-width">
        <style>* { box-sizing: border-box; margin: 0; padding: 0; border: 0 solid; } body { font: 12px/1.5 sans-serif; }
        .verify-watch-frame { display: flex; flex-direction: column; width: ${frameWidth}px; height: 844px; } ${css}</style><main></main>` });
      if (path.endsWith("/decisions.md")) return route.fulfill({ json: { entries } });
      if (path.endsWith("/linked-file")) return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="240"/>' });
      return route.abort();
    });
    await page.goto("http://wink.test/");
    await page.addScriptTag({ content: script });
    const visible = picks.filter((pick) => !pick.replacedBy).length;
    await page.locator("[data-timeline-pick]").nth(visible - 1).waitFor();
    expect(await page.locator("[data-result]").count()).toBe(results ? visible : 0);
    return page;
  }

  it.each(["en", "ko"])("keeps %s demo words whole with 4px to spare with and without Results", async locale => {
    const demo = await open(584, [], false, locale);
    const picks = await demo.evaluate(() => [...document.querySelectorAll("[data-timeline-pick]")].map(row => ({
      key: row.querySelector(".timeline-key")!.textContent!,
      picked: row.querySelector("[data-won] [data-text]")!.textContent!,
      over: [...row.querySelectorAll("[data-text] s")].map(s => s.textContent!),
    })));
    expect(picks.at(-1).over).toEqual([locale === "ko" ? "내일" : "Tomorrow"]);
    for (const view of ["demo", "desktop", "phone"]) {
      const page = view === "demo" ? demo : await open(view === "phone" ? 392 : 584, picks, true, locale);
      await page.addStyleTag({ content: `
        body { font-family: "Segoe UI Variable", "Segoe UI", "Malgun Gothic", system-ui, sans-serif; }
        html:lang(ko) { word-break: keep-all; overflow-wrap: break-word; }
      ` });
      if (view !== "phone") expect(await page.locator(".timeline-hint b").textContent()).toBe("86%");
      const frames = await page.evaluate(() => {
        const canvas = document.querySelector(".timeline-canvas")!;
        const sheet = document.querySelector(".timeline-sheet")!;
        const scale = () => new DOMMatrix(getComputedStyle(sheet).transform).a;
        return [0.86, 1].map(target => {
          if (scale() !== target) canvas.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: Math.log(scale() / target) / 0.0025 }));
          const tight: string[] = [];
          const range = document.createRange();
          for (const label of sheet.querySelectorAll("[data-text] > *")) {
            const width = label.getBoundingClientRect().width;
            for (const word of label.textContent!.matchAll(/\S+/g)) {
              range.setStart(label.firstChild!, word.index);
              range.setEnd(label.firstChild!, word.index + word[0].length);
              const lines = range.getClientRects();
              if (lines.length !== 1 || width - lines[0].width < 4) tight.push(word[0]);
            }
          }
          return { zoom: scale(), tight };
        });
      });
      expect.soft(frames, view).toEqual([{ zoom: 0.86, tight: [] }, { zoom: 1, tight: [] }]);
    }
  });

  it.each([false, true])("keeps answers and quotes inside the pane as the divider moves, results=%s", async results => {
    const picked = "No card (Recommended)";
    const said = "Keep the original question and answer together so I can see what I picked when I come back tomorrow. ".repeat(4).trim();
    const page = await open(971, [
      { key: "Should we put a card on Home for the next update?", picked, said: picked, over: ["Yes, put it on Home (Recommended)", "No, I'll try it at the 5090"] },
      { key: "When should we check again?", picked: "Today", over: ["Tomorrow"] },
      { key: "What should we remember for the next check?", picked: said, said },
    ], results);
    await page.addStyleTag({ content: 'body { font-family: "Segoe UI Variable", "Segoe UI", system-ui, sans-serif; }' });
    expect(await page.locator(".timeline-said q").last().textContent()).toBe(said);
    const failures = await page.evaluate(async () => {
      const pane = document.querySelector<HTMLElement>(".timeline-pane")!;
      const row = pane.querySelector("[data-timeline-pick]")!;
      const options = row.querySelector<HTMLElement>(".timeline-options")!;
      const wide = options.offsetWidth;
      const quote = row.querySelector(".timeline-note")!;
      const answer = row.querySelector<HTMLElement>("[data-won] [data-text] > span")!;
      const tomorrow = document.createRange();
      tomorrow.selectNodeContents(pane.querySelectorAll("[data-timeline-pick]")[1].querySelector("s")!);
      const failed: number[] = [];
      for (let width = 1020; width >= 380; width -= 40) {
        pane.style.width = `${width - 49}px`;
        await new Promise(requestAnimationFrame);
        const box = pane.getBoundingClientRect();
        const overflow = [...pane.querySelectorAll<HTMLElement>(".timeline-label, .timeline-pic, .timeline-note, .timeline-result, .timeline-result header")].some(node => {
          const rect = node.getBoundingClientRect();
          return node.scrollWidth > node.clientWidth || rect.left < box.left || rect.right > box.right;
        });
        const below = quote.getBoundingClientRect().top >= options.getBoundingClientRect().bottom;
        const moved = !pane.hasAttribute("data-results") && (below !== (width < 580) || options.offsetWidth !== wide);
        if (overflow || moved || answer.scrollHeight > answer.clientHeight || tomorrow.getClientRects().length !== 1) failed.push(width);
      }
      return failed;
    });
    expect(failures).toEqual([]);
  });

  it.each([390, 420, 590])("connects each result to its own pick at %ipx", async width => {
    const page = await open(width, [schedule, { ...schedule, key: "Which day fits the whole team during the holiday?" }, schedule]);
    const checked = await page.evaluate(() => {
      const cards = [...document.querySelectorAll("[data-result]")];
      const lines = [...document.querySelectorAll<SVGPathElement>("[data-ink=result]")];
      const phone = document.querySelector("[data-phone]");
      return cards.map((node, i) => {
        const label = node.parentElement!.querySelector("[data-label]")!.getBoundingClientRect();
        const card = node.getBoundingClientRect();
        const line = lines[i]!;
        const end = line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM()!);
        const hit = phone ? Math.abs(end.y - card.top) < 2 && end.x > card.left && end.x < card.right
          : Math.abs(end.x - card.left) < 2 && end.y > card.top && end.y < card.bottom;
        return hit && (phone ? card.top > label.bottom : card.top === label.top) && (!i || cards[i - 1]!.getBoundingClientRect().bottom < card.top);
      });
    });
    expect(checked).toEqual([true, true, true]);
  });

  it.each([390, 420, 590, 720])("aligns the result path and leaves the time beside the verdict at %ipx", async width => {
    const actual = { text: "Internationalization", who: "person", at: Date.now(), asExpected: false };
    const page = await open(width, [{ ...schedule, actual }, schedule], true, "en", width === 390 ? width : width - 49);
    await page.addStyleTag({ content: "body { font-family: Consolas, monospace; }" });
    expect(await page.locator(".timeline-result q").evaluate((q: HTMLElement) => q.offsetHeight / parseFloat(getComputedStyle(q).lineHeight))).toBeLessThan(1.1);
    if (width !== 390) expect(await page.evaluate(() => {
      const count = document.querySelector(".timeline-lane-title:last-child .timeline-lane-count")!.getBoundingClientRect();
      const oldest = document.querySelector("[data-end=oldest]")!.getBoundingClientRect();
      return count.top >= oldest.bottom || count.right <= oldest.left;
    })).toBe(true);
    const rows = await page.locator("[data-result]").evaluateAll((cards: HTMLElement[]) => cards.map(card => {
      const center = (selector: string) => {
        const box = card.querySelector(selector)?.getBoundingClientRect();
        return box && box.left + box.width / 2;
      };
      const label = card.querySelector("[data-verdict]")!.getBoundingClientRect();
      const time = card.querySelector("time")?.getBoundingClientRect();
      const rail = center(".timeline-result-rail");
      return {
        aligned: !!rail && rail === center(".timeline-result-mark"),
        fits: card.scrollWidth <= card.clientWidth,
        beside: !time || (time.left > label.right && time.top < label.bottom && time.bottom > label.top),
      };
    }));
    expect(rows).toEqual(Array(2).fill({ aligned: true, fits: true, beside: true }));
  });

  it.each([390, 420, 590])("shows at most three lines of an exact quote and keeps the whole message at %ipx", async width => {
    const text = "aw the part where it sticks its but into the present to open it up got sloppy, its faded. can you fix this part pls";
    const page = await open(width, [{ ...schedule, actual: { text, who: "person", at: Date.now() } }]);
    const quote = page.locator(".timeline-result q");
    expect(await quote.getAttribute("title")).toBe(text);
    const visible = await quote.textContent();
    expect(visible).toContain("...");
    expect(text).toContain(visible!.replace(/^\.\.\.|\.\.\.$/g, ""));
    expect(await quote.evaluate((el: HTMLElement) => el.offsetHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThan(3.1);
  });

  it.each([420, 590])("keeps the middle observation when the message starts with setup and ends with a request at %ipx", async width => {
    const text = "I refreshed the page and tried on my tablet and on my phone, the menu still jumps, please fix it.";
    const page = await open(width, [{ ...schedule, actual: { text, who: "person", at: Date.now() } }]);
    const quote = page.locator(".timeline-result q");
    expect(await quote.getAttribute("title")).toBe(text);
    expect(await quote.textContent()).toContain("the menu still jumps");
    expect(await quote.textContent()).not.toContain("please");
    expect(await quote.evaluate((el: HTMLElement) => el.offsetHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThan(3.1);
  });

  it("keeps the next link clear of an open older result on a phone", async () => {
    const page = await open(390, [schedule, { ...schedule, replacedBy: "2025-11-18 02:00" }, schedule, schedule]);
    await page.locator("[data-timeline-replaced]").evaluate((el: HTMLElement) => el.click());
    await page.locator('[data-ink="result"]').nth(3).waitFor({ state: "attached" });
    const checked = await page.evaluate(() => {
      const card = document.querySelector(".timeline-old [data-result]")!.getBoundingClientRect();
      const paths = document.querySelectorAll('[data-ink="link"]');
      return [...paths].map((path) => {
        const link = path.getBoundingClientRect();
        return link.top >= card.bottom - 1 || link.bottom <= card.top + 1;
      });
    });
    expect(checked).toEqual([true, true]);
  });

  it("wraps a word wider than the text choice inside it", async () => {
    const name = "NovemberReportPreview";
    const page = await open(584, [{ ...schedule, over: [name] }], false);
    expect(await page.evaluate(visibleChoices)).toEqual([name, report]);
    expect(await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("[data-text] s")!);
      return range.getClientRects().length;
    })).toBeGreaterThan(1);
  });

  it("keeps three loaded thumbnails apart and inside the Picks lane beside Results", async () => {
    const page = await open(468, [logo]);
    await page.locator(".timeline-open img[data-loaded]").nth(2).waitFor();
    const gaps = await page.evaluate(() => {
      const lane = document.querySelector(".timeline-left")!.getBoundingClientRect();
      const [a, b, c] = [...document.querySelectorAll(".timeline-open")].map(el => el.getBoundingClientRect());
      return [a.left - lane.left, b.left - a.right, c.left - b.right, lane.right - c.right, a.width, b.width, c.width];
    });
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0);
    expect(Math.min(...gaps.slice(-3))).toBeGreaterThan(0);
  });

  it.each([360, 390, 392])("shows both weekdays on a %ipx touch screen without Results", async width => {
    const page = await open(width, [schedule], false);
    expect(await page.evaluate(visibleChoices)).toEqual([...schedule.over, report]);
  });

  it.each([360, 468])("shows a picture caption and both text choices together at %ipx", async width => {
    const name = "NovemberReportPreview";
    const page = await open(width, [{ ...schedule, over: [name, ...schedule.over], overPictures: [{ path: "a.png", caption: name }], said: "Use the later date." }]);
    await page.locator(".timeline-open img[data-loaded]").waitFor();
    expect(await page.evaluate(visibleChoices)).toEqual([name, report, ...schedule.over]);
  });

  it.each([360, 392, 468, 483, 680])("keeps weekdays whole and the selected text wider than tall beside a thumbnail at %ipx", async width => {
    const name = "NovemberReportPreview";
    const picked = "Send the final report on Friday";
    const other = "Send the final report on Monday";
    const page = await open(width, [{ key: "Weekly report", picked, over: [name, other], overPictures: [{ path: "a.png", caption: name }], said: "Use the later date for the weekly digest." }]);
    await page.locator(".timeline-open img[data-loaded]").waitFor();
    expect(await page.evaluate(visibleChoices)).toEqual([name, picked, other]);
    const layout = await page.evaluate(() => {
      const winner = document.querySelector("[data-won] [data-text]")!.getBoundingClientRect();
      const words = [...document.querySelectorAll("[data-text] > *")].map(label => {
        const range = document.createRange();
        range.selectNodeContents(label);
        const lines = range.getClientRects().length;
        range.setStart(label.firstChild!, label.textContent!.lastIndexOf(" ") + 1);
        return { lines, weekday: range.getClientRects().length };
      });
      return { wide: winner.width > winner.height, words };
    });
    expect(layout.wide).toBe(true);
    expect(layout.words).toMatchObject([{ weekday: 1 }, { weekday: 1 }]);
    expect(layout.words[0].lines).toBeLessThanOrEqual(3);
    expect(layout.words[1].lines).toBeLessThanOrEqual(4);
  });

  it.each([483, 680])("keeps short and quoted picks compact and clear of search when zooming a %ipx pane", async width => {
    const said = "Keep the date and title with each photo so the team can find the version they approved. ".repeat(2).trim();
    const picks = Array.from({ length: 8 }, (_, i) => ({ key: "Which details should appear in the weekly report?", picked: i ? said : "Top bar", said }));
    const page = await open(width, picks);
    expect(await page.locator(".timeline-hint b").textContent()).toBe("86%");
    const heights = await page.locator("[data-won] [data-text]").evaluateAll((nodes: HTMLElement[]) => nodes.map(n => n.offsetHeight));
    expect(heights).toHaveLength(picks.length);
    expect(heights[0]).toBe(40);
    expect(Math.max(...heights)).toBeLessThanOrEqual(heights[0] + 10);
    expect(await page.locator(".timeline-said q").last().textContent()).toBe(said);
    const frames = await page.evaluate(() => {
      const canvas = document.querySelector(".timeline-canvas")!;
      const sheet = document.querySelector(".timeline-sheet")!;
      const box = canvas.getBoundingClientRect();
      const search = document.querySelector(".timeline-search")!.getBoundingClientRect();
      const rows = [...sheet.querySelectorAll("[data-timeline-pick]")];
      const scale = () => new DOMMatrix(getComputedStyle(sheet).transform).a;
      return [0.3, 0.62, 0.86, 1, 1.5, 2.5].map(target => {
        canvas.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, deltaY: Math.log(scale() / target) / 0.0025 }));
        canvas.querySelector<HTMLElement>('[data-end="oldest"]')!.click();
        const first = rows[0].getBoundingClientRect();
        canvas.querySelector<HTMLElement>('[data-end="newest"]')!.click();
        const last = rows.at(-1)!.getBoundingClientRect();
        const left = Math.min(...[...sheet.querySelectorAll(".timeline-note, .timeline-label, .timeline-pic")].map(el => el.getBoundingClientRect().left));
        const underSearch = document.elementsFromPoint(search.left + 30, search.bottom - 1).some(el => canvas.contains(el));
        return { target, zoom: scale(), first: first.top >= search.bottom && first.top < box.bottom, last: last.bottom <= box.bottom + 1 && last.bottom > search.bottom, left: left >= box.left, underSearch };
      });
    });
    for (const frame of frames) {
      expect(frame.zoom).toBeCloseTo(frame.target);
      expect(frame).toMatchObject({ first: true, last: true, left: true, underSearch: false });
    }
  });
});

function visibleChoices() {
  const choices = [...document.querySelectorAll<HTMLElement>(".timeline-option")];
  return choices.map(option => {
    const label = option.querySelector<HTMLElement>("[data-text], .timeline-caption")!;
    const box = label.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(label);
    const fits = [...range.getClientRects()].every(r => r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1);
    return fits && box.width > 0 && box.height > 0 ? label.textContent : null;
  });
}
