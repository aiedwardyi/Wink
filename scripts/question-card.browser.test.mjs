// Lays the question card out at a phone's width and in every theme: what is cut and what can be read need a real browser.
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "vite";

const server = JSON.stringify({ bots: [], groups: [], routines: [], engines: [], instances: [{
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" }, models: { default: "claude", options: [{ id: "claude", label: "Claude" }] },
  rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: 40, resetsAt: Date.now() + 86_400_000 }] },
}] });
/** The usage board of an account with three windows, two rows of them on a phone. */
const threeWindows = JSON.stringify({ version: 1, revision: 1, cursor: "1", full: true, at: Date.now(), runs: "known", engines: [{ engine: "claude", base: "claude", mainId: "claude", events: [], accounts: [{
  id: "claude", number: 1, nickname: null, name: "Claude 1", main: true, signIn: "ready", coverage: "complete", observedAt: Date.now(), history: { fine: [], coarse: [] }, bots: [], workers: [],
  windows: [["five_hour", "session", 300], ["seven_day", "week", 10080], ["seven_day_opus", "other", 10080]].map(([id, kind, windowMinutes]) => ({ id, kind, windowMinutes, usedPercent: 40, resetsAt: Date.now() + 86_400_000 })),
}] }] });
const entry = `
  import { createRoot } from "react-dom/client";
  import { ChatView } from "@/components/ChatView";
  import { PeopleListBody } from "@/components/WorkerRows";
  import { I18nProvider } from "@/lib/i18n";
  import { selectReplyDraft } from "@/lib/drafts";
  import { OFFERED_SKINS, stampSkin } from "@/lib/skins";
  import { StoreProvider } from "@/state/store";
  import "@/styles.css";
  import "@/components/MemberCard.css";

  const ask = (id, at, subtitle) => ({ id, at, role: "bot", kind: "options", card: { title: "Question", subtitle, askUser: true, staysOpen: true, options: ["On the start page (my pick)", "In Contact", "In the top bar"], details: ["The first thing people see", "Far down the page", "Always in sight"] } });
  const messages = [{ id: "m", at: 1, role: "user", kind: "text", text: "Where do the hours go?" }, ask("q1", 2, "Send the menu to the printer today?"), ask("q2", 3, "Which place is the best one for the opening hours of the shop?")];
  const bot = { id: "one", threadId: "thread-one", name: "Notebook", color: "blue", busy: true, activity: "thinking", modelSelection: { instanceId: "claude", model: "claude" } };
  const root = createRoot(document.getElementById("app"));
  const show = (questions, quote) => {
    if (quote) selectReplyDraft("one", "thread-one", "m");
    root.render(<I18nProvider><StoreProvider><ChatView key={String(quote)} bot={{ ...bot, messages: messages.slice(0, 1 + questions) }} /></StoreProvider></I18nProvider>);
  };
  const members = (width, bots) => root.render(<I18nProvider><StoreProvider><div data-members="" className="flex h-96" style={{ width }}><PeopleListBody
    roster={{ name: "Shop", people: [{ id: "host", name: "Sam", kind: "you", here: true, bots: bots.map((bot, i) => ({ id: "b" + i, owner: "host", avatar: { name: bot.name, color: "blue" }, modelDriverKind: "claudeAgent", status: "idle", isLead: false, ...bot })) }], bots: [], strays: [], removed: [] }}
    onMention={() => {}} actions={{ isShared: (bot) => bot.shared }} /></div></StoreProvider></I18nProvider>);
  Object.assign(window, { show, members, stampSkin, skins: OFFERED_SKINS.map((skin) => skin.id) });
  show(2);
`;
const shell = '<!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1"><div class="flex h-dvh flex-col" id="app"></div><script type="module" src="/check.jsx"></script></html>';
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** The rows down to the message box and the parts inside it as they stand from top to bottom, with what the screen or a box around it hides of each and what lies over the one above it. */
const stack = () => {
  const parts = { thinking: "[data-turn-mascot]", bar: "[data-usage-meter]", question: "[data-question-row]", dismiss: '[data-question-row] [aria-label="Dismiss question"]', box: "[data-orbit-composer-frame]", picture: "[data-attachment-tray] img", remove: '[aria-label="Remove image"]', text: "[data-orbit-composer]", send: '[aria-label="Send message"], [aria-label="Stop this turn"]' };
  const seen = Object.entries(parts).map(([name, selector]) => {
    const el = document.querySelector(selector);
    const box = el.getBoundingClientRect();
    let cut = Math.max(-box.left, -box.top, box.right - innerWidth, box.bottom - innerHeight);
    for (let at = el.parentElement; at !== document.body; at = at.parentElement) {
      if (getComputedStyle(at).overflowY === "visible") continue;
      const pane = at.getBoundingClientRect();
      cut = Math.max(cut, pane.left - box.left, pane.top - box.top, box.right - pane.right, box.bottom - pane.bottom);
    }
    return { name, top: box.top, bottom: box.bottom, cut: Math.max(0, Math.round(cut)) };
  });
  const box = seen.find(({ name }) => name === "box");
  const [rows, inside] = [["thinking", "bar", "question", "box"], ["picture", "text", "send"]].map((names) => seen.filter(({ name }) => names.includes(name)).sort((a, b) => a.top - b.top));
  return {
    order: rows.map(({ name }) => name).join(", "),
    inside: inside.filter(({ top, bottom }) => top >= box.top && bottom <= box.bottom).map(({ name }) => name).join(", "),
    cut: seen.filter(({ cut }) => cut).map(({ name, cut }) => `${name} ${cut}px`),
    covering: [rows, inside].flatMap((parts) => parts.slice(1).filter(({ top }, i) => parts[i].bottom > top + 0.5).map(({ name }) => name)),
  };
};

/** Resolves once three frames in a row lay the message box and the question out alike. */
const still = async () => {
  for (let last = "", same = 0; same < 3; ) {
    await new Promise(requestAnimationFrame);
    const now = [...document.querySelectorAll("[data-pending-question], [data-term-choices], [data-usage-meter], [data-orbit-composer-frame] *")].map((el) => { const box = el.getBoundingClientRect(); return [box.top, box.height]; }).join();
    same = now === last ? same + 1 : 0;
    last = now;
  }
};

/** What is wrong with the message box as it stands: a part over another, off the page, or squeezed out of turn. `tight` is a page a phone's keyboard cut short. */
const crowding = (tight) => {
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    let [top, bottom] = [Math.max(0, box.top), Math.min(innerHeight, box.bottom)];
    for (let at = el.parentElement; at !== document.body; at = at.parentElement) {
      if (getComputedStyle(at).overflowY === "visible") continue;
      const pane = at.getBoundingClientRect();
      [top, bottom] = [Math.max(top, pane.top), Math.min(bottom, pane.bottom)];
    }
    return { left: box.left, right: box.right, top, bottom, height: Math.max(0, bottom - top), whole: box.height };
  };
  const all = (selector) => [...document.querySelectorAll(selector)];
  const wrong = [];
  const status = document.querySelector("[data-catching-up]");
  if (!status?.offsetHeight || shown(status).height < shown(status).whole - 0.5) wrong.push("the catching-up line is cut");
  const [bar, text, send] = ["[data-usage-meter]", "[data-orbit-composer]", "[data-orbit-composer-frame] button.bg-accent:last-of-type"].map((selector) => document.querySelector(selector));
  const extras = all('[data-attachment-tray] img, [data-orbit-composer-frame] button:has(> svg.lucide-x)');
  for (const [name, part] of [["bar", bar], ["text", text]]) {
    const on = shown(part);
    if (on.height < Math.min(on.whole, 18) - 0.5) wrong.push(name + " is cut to " + Math.round(on.height));
    for (const extra of extras.map(shown)) {
      if (extra.height && extra.left < on.right && extra.right > on.left && extra.top < on.bottom - 0.5 && extra.bottom > on.top + 0.5) wrong.push("a picture, a quote or an x stands over the " + name);
    }
    const at = document.elementFromPoint(on.left + 30, on.top + 12);
    if (!part.contains(at)) wrong.push("something covers the " + name);
  }
  const foot = shown(send);
  if (foot.height < foot.whole - 0.5) wrong.push("Send shows " + Math.round(foot.height) + " of " + foot.whole);
  else if (!send.contains(document.elementFromPoint((foot.left + foot.right) / 2, (foot.top + foot.bottom) / 2))) wrong.push("something covers Send");
  const lines = text.value.split("\n").length * 24 + 8;
  const height = text.getBoundingClientRect().height;
  if (height < Math.min(lines, 80) - 0.5) wrong.push("the text is " + Math.round(height) + " high");
  const pictures = extras.length ? Math.max(...[...extras, ...all("[data-orbit-composer-frame] .border-l-2")].map((extra) => shown(extra).height)) : null;
  if (pictures !== null && pictures < 8) wrong.push("no strip of the pictures or the quote shows");
  const row = document.querySelector("[data-question-row]");
  if (row && shown(row).height < shown(row).whole - 0.5) wrong.push("the folded question is cut");
  const words = document.querySelector("[data-question-body]");
  if (words) {
    const card = words.closest("[data-pending-question]");
    const name = shown([...card.querySelectorAll("span")].find((el) => /asks|질문/.test(el.textContent) && !el.children.length));
    if (name.height < name.whole - 1) wrong.push("the open question's name shows " + Math.round(name.height));
    if (![...card.querySelectorAll("[data-term-choices] > button")].some((el) => shown(el).height >= shown(el).whole - 1)) wrong.push("no choice of the open question shows whole");
    for (const el of card.querySelectorAll("button, [tabindex='0']")) {
      const before = document.activeElement;
      el.focus();
      if (document.activeElement === el && shown(el).height < Math.min(shown(el).whole, 16)) wrong.push("the keyboard reaches a hidden " + (el.textContent || el.ariaLabel));
      before.focus({ preventScroll: true });
    }
    card.querySelector("[data-term-choices]").scrollTop = 0;
  }
  if (tight && pictures !== null && pictures > 30) {
    if (height < Math.min(lines, 144) - 0.5) wrong.push("the text gave way before the pictures");
    if (words && words.scrollHeight > words.clientHeight + 1 && words.clientHeight < 60) wrong.push("the question's words gave way before the pictures");
  }
  return [...new Set(wrong)];
};

/** What stands left and right of a part inside the card, in whole pixels. */
const beside = (selectors) => {
  const card = document.querySelector("[data-pending-question]").getBoundingClientRect();
  return selectors.map((selector) => {
    const box = document.querySelector("[data-pending-question]").querySelector(selector).getBoundingClientRect();
    return [Math.round(box.left - card.left), Math.round(card.right - box.right)];
  });
};

/** Words, numbers and icon buttons of the card under 4.5 to 1, theme by theme. */
const unreadable = () => {
  const pen = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const light = (colors) => {
    pen.clearRect(0, 0, 1, 1);
    for (const color of colors) {
      pen.fillStyle = color;
      pen.fillRect(0, 0, 1, 1);
    }
    const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map((value) => value / 255).map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
  };
  const parts = [...document.querySelector("[data-pending-question]").querySelectorAll("*")].filter((el) => el.matches("button:not(:disabled):has(> svg), [data-choice-number]") || [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.data.trim()));
  return window.skins.flatMap((skin) => {
    window.stampSkin(skin);
    return parts.flatMap((el) => {
      const under = [];
      for (let at = el; at; at = at.parentElement) under.unshift(getComputedStyle(at).backgroundColor);
      const [high, low] = [light(under), light([...under, getComputedStyle(el).color])].sort((a, b) => b - a);
      return high / low < 4.5 ? [`${skin}: ${el.textContent || el.getAttribute("aria-label") || el.dataset.choiceNumber} ${(high / low).toFixed(2)}`] : [];
    });
  });
};

/** Each bot of the Members list: the letters of its name that can be read, whether its status stands beside the name, and what lies over another part or past the row. A model that finds no room wraps out of sight, the dots wait for the pointer. */
const botRows = () => [...document.querySelectorAll("[data-room-bot]")].map((row) => {
  const box = (el) => el.getBoundingClientRect();
  const name = [...row.querySelectorAll("span.font-medium")].find((el) => el.firstChild?.nodeType === Node.TEXT_NODE);
  const text = name.firstChild;
  const right = (to) => {
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, to);
    return range.getBoundingClientRect().right;
  };
  const pen = document.createElement("canvas").getContext("2d");
  pen.font = getComputedStyle(name).font;
  const end = box(name).right + 0.5;
  const letters = right(text.length) <= end ? text.length : [...text.data].filter((_, i) => right(i + 1) + pen.measureText("…").width <= end).length;
  const status = row.querySelector("[data-worker-state]");
  const parts = { name, model: row.querySelector("[data-bot-model-line]"), status, shared: row.querySelector("[data-bot-shared]") };
  const shown = Object.entries(parts).filter(([, el]) => el?.checkVisibility() && box(el).top < box(el.parentElement).bottom);
  const over = shown.flatMap(([a, x], i) => shown.slice(i + 1).filter(([, y]) => Math.min(box(x).right, box(y).right) - Math.max(box(x).left, box(y).left) > 0.5 && Math.min(box(x).bottom, box(y).bottom) - Math.max(box(x).top, box(y).top) > 0.5).map(([b]) => a + " over " + b));
  const past = shown.filter(([, el]) => box(el).right > box(row).right + 0.5 || box(el).bottom > box(row).bottom + 0.5).map(([part]) => part + " past the row");
  const middle = box(name).top + box(name).height / 2;
  return { name: text.data, readable: letters >= Math.min(3, text.length) ? "yes" : letters + " letters", status: status && (box(status).top < middle && box(status).bottom > middle ? "beside" : "below"), wrong: [...over, ...past] };
});

describe.skipIf(!process.env.PLAYWRIGHT)("the question card in a real layout", { timeout: 60_000 }, () => {
  let root, vite, browser, origin;

  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    root = await mkdtemp(join(tmpdir(), "question-card-"));
    vite = await createServer({
      configFile: false, cacheDir: join(root, "vite"), resolve: { alias: { "@": resolve("src") } },
      esbuild: { jsx: "automatic" },
      plugins: [tailwindcss(), {
        name: "question-card",
        resolveId(id) { if (id === "/check.jsx") return id; },
        load(id) { if (id === "/check.jsx") return entry; },
        // the Members list by itself
        transform(code, id) { if (id.endsWith("/WorkerRows.tsx")) return code + "\nexport { PeopleListBody };"; },
        configureServer(vite) {
          vite.middlewares.use((req, res, next) => {
            if (req.url === "/check") {
              res.setHeader("content-type", "text/html");
              return res.end(shell);
            }
            if (req.url === "/api/attachments") return res.end('{"path":"shop.png","mime":"image/png","bytes":70}');
            if (req.url.startsWith("/api/catching-up/")) return res.end('{"catchingUp":true}');
            if (req.url.startsWith("/api/")) return res.end(server);
            next();
          });
        },
      }],
      server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
      optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
    });
    await vite.listen();
    origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const folded = () => document.querySelectorAll("[data-pending-question]").length === 1 && document.querySelector("[data-question-row]") !== null;

  const attach = async (page, count = 1) => {
    const before = await page.locator("[data-attachment-tray] img").count();
    await page.locator('[data-orbit-composer-frame] input[type="file"][multiple]').setInputFiles(Array.from({ length: count }, (_, i) => ({ name: `shop${before + i}.png`, mimeType: "image/png", buffer: picture })));
    await page.locator("[data-attachment-tray] img").nth(before + count - 1).waitFor();
  };

  async function open(width, touch = width < 768, { locale, windows } = {}) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, reducedMotion: "reduce", hasTouch: touch, isMobile: touch });
    page.setDefaultTimeout(20_000);
    await page.route("**/*", (route) => (route.request().url().startsWith(origin + "/") ? route.continue() : route.abort()));
    if (locale) await page.addInitScript((locale) => localStorage.setItem("omb-locale", locale), locale);
    if (windows === 3) await page.route("**/api/usage/board*", (route) => route.fulfill({ body: threeWindows, contentType: "application/json" }));
    await page.goto(origin + "/check");
    if (windows === 3) await page.locator('[data-windows="3"]').waitFor();
    await page.locator("[data-question-body]").waitFor();
    await page.locator("[data-usage-meter]").waitFor();
    return page;
  }

  // the page heights a phone's keyboard leaves
  it.each([[392, 436], [360, 400]])("at %i wide shows a folded question, the usage bar and the message box with a 60px picture in it whole and in order", async (width, keyboard) => {
    const page = await open(width);
    await attach(page);
    await page.waitForFunction(folded);
    expect(await page.locator("[data-attachment-tray] img").boundingBox()).toMatchObject({ width: 60, height: 60 });
    const whole = { order: "thinking, question, bar, box", inside: "picture, text, send", cut: [], covering: [] };
    await expect.poll(() => page.evaluate(stack), { timeout: 10_000 }).toEqual(whole);
    await page.locator("textarea[data-orbit-composer]").fill("After we moved the hours the page looks a lot better now.");
    await page.setViewportSize({ width, height: keyboard });
    await expect.poll(() => page.evaluate(stack), { timeout: 10_000 }).toEqual(whole);
    // a long message takes its room from the picture, never past the foot of the screen
    await page.locator("textarea[data-orbit-composer]").fill("The phone number still sits under the map where nobody looks for it. ".repeat(6));
    await expect.poll(async () => (await page.evaluate(stack)).cut.filter((part) => /^(bar|question|dismiss|box|text|send) /.test(part)), { timeout: 10_000 }).toEqual([]);
    await page.close();
  });

  it.each([[392, 760], [392, 436], [360, 400], [1440, 760]])("at %i x %i lets the text grow as tall with a picture and a quote in the box as without", async (width, height) => {
    const page = await open(width);
    await page.setViewportSize({ width, height });
    const heights = async () => {
      const seen = [];
      for (const lines of [1, 2, 6, 12]) {
        await page.locator("textarea[data-orbit-composer]").fill(Array(lines).fill("Hours").join("\n"));
        seen.push(await page.evaluate(() => document.querySelector("[data-orbit-composer]").getBoundingClientRect().height));
      }
      return seen;
    };
    const without = await heights();
    await page.evaluate(() => window.show(2, true));
    await attach(page);
    await page.locator('[data-attachment-tray] [aria-label="Cancel reply"]').waitFor();
    expect(await heights()).toEqual(without);
    await page.waitForFunction(folded);
    expect((await page.evaluate(stack)).cut.filter((part) => /^(bar|question|dismiss|box|text|send) /.test(part))).toEqual([]);
    await page.close();
  });

  it("held halfway down lies over all it covers in every theme, and the chat comes down with it and goes back", async () => {
    const page = await open(392);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.evaluate(() => window.stampSkin("github-dimmed"));
    const look = () => page.evaluate(() => {
      const card = document.querySelector("[data-pending-question]:has([data-question-body])");
      const box = card.getBoundingClientRect();
      const over = [];
      for (let y = box.top + 10; y < Math.min(box.bottom, innerHeight) - 4; y += 9) for (let x = box.left + 16; x < box.right - 16; x += 23) if (!card.contains(document.elementFromPoint(x, y))) over.push([x, y]);
      const gap = Math.round(box.top - document.querySelector("[data-orbit-transcript]").getBoundingClientRect().bottom);
      return { top: Math.round(box.top), gap, over: over.length };
    });
    await page.evaluate(still);
    const rest = await look();
    expect(rest.over).toBe(0);
    const cdp = await page.context().newCDPSession(page);
    const finger = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 190, y }] });
    const by = Math.round((await page.locator("[data-pending-question]").last().boundingBox()).height / 2);
    await finger("touchStart", rest.top + 20);
    for (let step = 1; step <= 6; step++) await finger("touchMove", rest.top + 20 + by * step / 6);
    await page.evaluate(still);
    expect(await look()).toEqual({ ...rest, top: rest.top + by });
    expect(await page.evaluate(() => {
      const card = document.querySelector("[data-pending-question]:has([data-question-body])");
      const clear = window.skins.filter((skin) => { window.stampSkin(skin); return !/^rgb\(/.test(getComputedStyle(card).backgroundColor); });
      window.stampSkin("github-dimmed");
      return clear;
    })).toEqual([]);
    for (let step = 5; step >= 0; step--) await finger("touchMove", rest.top + 20 + by * step / 6);
    await finger("touchEnd");
    await page.waitForFunction(() => !document.querySelector("[data-sheet-moving]"));
    await page.evaluate(still);
    expect(await look()).toEqual(rest);
    await page.close();
  });

  const pages = [[360, 320], [360, 400], [392, 436], [1440, 760]].flatMap(([width, height]) => ["en", "ko"].flatMap((locale) => [1, 3].map((windows) => [width, height, locale, windows])));
  it.each(pages)("at %i x %i in %s with %i usage windows keeps the bar, the question, the pictures, the text and Send apart and in sight", async (width, height, locale, windows) => {
    const page = await open(width, undefined, { locale, windows });
    await page.setViewportSize({ width, height });
    const text = page.locator("textarea[data-orbit-composer]");
    const wrong = [];
    for (const pictures of [0, 1, 6]) {
      if (pictures) await attach(page, pictures === 1 ? 1 : 5);
      for (const quote of [false, true]) {
        for (const question of ["no", "folded", "open"]) {
          await text.fill("Hours");
          await page.evaluate(([questions, quote]) => window.show(questions, quote), [question === "no" ? 0 : 2, quote]);
          const cancel = page.locator('[data-orbit-composer-frame] :is([aria-label="Cancel reply"], [aria-label="답장 취소"])');
          if (!quote && await cancel.count()) await cancel.evaluate((button) => button.click());
          if (question === "no") await page.locator("[data-pending-question]").waitFor({ state: "detached" });
          else {
            const other = page.locator(`[data-pending-question] button[aria-expanded="${question === "folded"}"]`).last();
            await page.locator("[data-pending-question]").first().waitFor();
            if (await other.count()) await other.evaluate((button) => button.click());
            await page.waitForFunction((open) => document.querySelectorAll("[data-pending-question]").length === 1 && (document.querySelector("[data-question-body]") !== null) === open, question === "open");
          }
          await page.waitForFunction(([pictures, quote]) => document.querySelectorAll("[data-attachment-tray] img").length === pictures && (document.querySelectorAll("[data-orbit-composer-frame] button:has(> svg.lucide-x)").length > pictures) === quote, [pictures, quote]);
          for (const lines of [1, 6, 12]) {
            await text.fill(Array(lines).fill("Hours").join("\n"));
            await page.evaluate(still);
            const found = await page.evaluate(crowding, height < 600);
            if (found.length) wrong.push(`${pictures} pictures, ${quote ? "a" : "no"} quote, ${question} question, ${lines} lines: ${found.join("; ")}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    await page.close();
  });

  it.each([[350, "en"], [300, "en"], [350, "ko"], [300, "ko"]])("in a Members list of %i px in %s a bot with a model, a Shared tag and a status keeps them on one line and the start of its name in sight", async (width, locale) => {
    const page = await open(1440, false, { locale });
    const away = { modelText: "Opus 5.5", shared: true, unreachablePc: "Ann Smith" };
    await page.evaluate(([width, away]) => window.members(width, [
      { ...away, name: "Bookkeeping" }, { ...away, name: "Scout" }, { ...away, name: "가게 예약 담당자 봇" }, { ...away, name: "Scout", shared: false, modelText: undefined, unreachablePc: "Bo" },
      { name: "Scout", modelText: "Opus 5.5", shared: true },
    ]), [width, away]);
    await page.locator("[data-room-bot]").nth(4).waitFor();
    const rows = await page.evaluate(botRows);
    expect(rows).toEqual(["Bookkeeping", "Scout", "가게 예약 담당자 봇", "Scout", "Scout"].map((name, i) => ({ name, readable: "yes", status: i < 4 ? "beside" : null, wrong: [] })));
    await page.close();
  });

  it("keeps the caret in sight when the page gets short under a long message", async () => {
    const page = await open(360);
    const text = page.locator("textarea[data-orbit-composer]");
    await text.focus();
    for (let line = 0; line < 11; line++) await page.keyboard.type("Hours\n");
    await page.keyboard.type("Last");
    await page.setViewportSize({ width: 360, height: 320 });
    await expect.poll(() => text.evaluate((el) => ({ least: el.clientHeight >= 80, end: el.scrollHeight - el.scrollTop - el.clientHeight < 12 })), { timeout: 5_000 }).toEqual({ least: true, end: true });
    await page.setViewportSize({ width: 360, height: 760 });
    // both sizes in one frame would show the box no change
    await page.evaluate(still);
    // the seventh of twelve lines, last of the six in sight
    await text.evaluate((el) => { el.setSelectionRange(38, 38); el.scrollTop = 28; });
    await page.setViewportSize({ width: 360, height: 320 });
    await expect.poll(() => text.evaluate((el) => ({ least: el.clientHeight >= 80, line: 8 + 6 * 24 >= el.scrollTop && 8 + 7 * 24 <= el.scrollTop + el.clientHeight })), { timeout: 5_000 }).toEqual({ least: true, line: true });
    await page.close();
  });

  it.each([392, 360, 1440])("at %i wide keeps the usage bar on the message box while a question opens, folds and goes", async (width) => {
    const page = await open(width);
    const places = () => page.evaluate(() => {
      const [bar, box] = ["[data-usage-meter]", "[data-orbit-composer-frame]"].map((selector) => document.querySelector(selector).getBoundingClientRect());
      return { bar: bar.top, gap: box.top - bar.bottom };
    });
    const opened = await places();
    await page.locator('[data-pending-question] button[aria-expanded="true"]').click();
    await page.waitForFunction(folded);
    const row = await places();
    await page.evaluate(() => window.show(0));
    await page.locator("[data-pending-question]").waitFor({ state: "detached" });
    const gone = await places();
    expect({ opened, row, gone }).toEqual({ opened: { bar: gone.bar, gap: 6 }, row: { bar: gone.bar, gap: 6 }, gone: { bar: gone.bar, gap: 6 } });
    await page.close();
  });

  it("keeps a terminal theme's prompt sign beside the text under a picture", async () => {
    const page = await open(1440);
    await page.evaluate(() => window.show(0));
    const lines = async () => {
      const seen = {};
      for (const skin of await page.evaluate(() => window.skins)) {
        const sign = await page.evaluate((skin) => {
          window.stampSkin(skin);
          document.activeElement.blur();
          return getComputedStyle(document.querySelector("[data-orbit-composer-frame]"), "::after").content;
        }, skin);
        if (sign !== '">"' && sign !== '"$"') continue;
        await page.locator("[data-usage-meter]").waitFor({ state: "detached" });
        const { x, y, height } = await page.locator("[data-orbit-composer]").boundingBox();
        seen[skin] = (await page.screenshot({ clip: { x, y, width: 28, height } })).toString("base64");
      }
      return seen;
    };
    const without = await lines();
    await attach(page);
    const beside = await lines();
    expect(Object.keys(without).length).toBeGreaterThan(0);
    expect(Object.keys(without).filter((skin) => without[skin] !== beside[skin])).toEqual([]);
    await page.close();
  });

  it.each([392, 360, 1440])("at %i wide gives one of two questions and its choices the card's whole width, open and folded", async (width) => {
    const page = await open(width);
    const card = await page.evaluate(beside, ["[data-question-body]", "[data-term-choices]"]);
    await page.locator('[data-pending-question] button[aria-expanded="true"]').click();
    await page.waitForFunction(folded);
    const [[row]] = await page.evaluate(beside, ['button[aria-expanded="false"] > :last-child']);
    expect({ card, row }).toEqual({ card: [[17, 17], [17, 17]], row: 17 });
    await page.close();
  });

  it("reads at 4.5 to 1 in every theme, folded, open and under the pointer", async () => {
    const page = await open(392, false);
    await page.locator("[data-term-choices] > button").first().hover();
    const card = await page.evaluate(unreadable);
    await page.locator('[data-pending-question] button[aria-expanded="true"]').click();
    await page.waitForFunction(folded);
    expect({ card, row: await page.evaluate(unreadable) }).toEqual({ card: [], row: [] });
    await page.close();
  });

  it("marks the choice under the pointer in every theme", async () => {
    const page = await open(392, false);
    await page.locator("[data-term-choices] > button").first().hover();
    const unmarked = await page.evaluate(() => window.skins.filter((skin) => {
      window.stampSkin(skin);
      const [under, other] = [...document.querySelectorAll("[data-term-choices] > button")].map((choice) => getComputedStyle(choice)).map(({ backgroundColor, color }) => backgroundColor + color);
      return under === other;
    }));
    expect(unmarked).toEqual([]);
    await page.close();
  });
});
