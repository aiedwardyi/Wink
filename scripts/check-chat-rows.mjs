// Run after verify-wink launch and seed. The two empty chats stay in its throwaway home.
// The fixture supplies the same exchange to the saved transcript and to the page's turn stream.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { screenHistory } from "../server/t3/screen-history.mjs";
import { presentHistory } from "../server/t3/screen-talk.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const { url, token } = JSON.parse(readFileSync(join(process.env.WINK_VERIFY_ROOT, "state.json"), "utf8"));
assert.match(url, /^http:\/\/127\.0\.0\.1:897[0-8]$/);
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
async function api(path, body) {
  const response = await fetch(url + path, { headers, method: body ? "POST" : "GET", body: JSON.stringify(body) });
  assert.ok(response.ok, path);
  return response.json();
}

const { bots } = await api("/api/bots?messages=0");
const account = (await api("/api/instances")).instances.find(row => row.instanceId === "codex");
const modelSelection = { mode: "pinned", instanceId: "codex", model: account.models.default || account.models.options[0].id };
for (const name of ["Question", "Answer", "Start"]) {
  if (!bots.some(bot => bot.name === name)) {
    const { bot } = await api("/api/bots", { name, title: "", job: "Review the menu.", modelSelection });
    bots.push(bot);
  }
}
const [sender, recipient] = ["Question", "Answer"].map(name => bots.find(bot => bot.name === name));
const question = "When do we open?", answer = "At nine.";
const comm = (peer, bot) => ({ peer, withName: bot.name, withBotId: bot.id, withColor: bot.color, groupId: "pair" });
const outgoing = [
  { role: "user", kind: "text", text: "Check the hours." },
  { role: "bot", kind: "activity", tool: { name: "Message to @Answer" }, text: question, comm: comm("message", recipient) },
  { role: "bot", kind: "activity", tool: { name: "Reply from @Answer" }, text: answer, comm: comm("reply", recipient) },
  { role: "bot", kind: "text", text: "The hours are correct." },
];
const incoming = [
  { role: "bot", kind: "activity", tool: { name: "Message from @Question" }, comm: comm("from", sender) },
  { role: "user", kind: "text", text: "@Question\n\n" + question, from: { botId: sender.id, name: sender.name }, comm: comm("from", sender) },
  { role: "bot", kind: "text", text: answer },
];

const steps = [
  { role: "user", kind: "text", text: "Check the menu." },
  { role: "bot", kind: "activity", tool: { name: "Read menu.ts", ok: true } },
  { role: "bot", kind: "text", text: "The menu is ready." },
];

const reply = text => [{ role: "user", kind: "text", text: "Show the menu." }, { role: "bot", kind: "text", text }];
const reactions = reply("Ready.").map((row, i) => ({ ...row,
  reactions: i ? [{ emoji: "🎉", by: "user" }] : [{ emoji: "👀", by: recipient.id }],
}));
const rich = {
  code: reply('Here it is.\n\n```ts\nconst menu = ["Pancakes", "Waffles"]\n```'),
  table: reply("| Day | Opens |\n| --- | --- |\n| Weekdays | 9 am |\n| Saturday | 10 am |"),
  file: reply("Open [menu.ts](C:/sample/menu.ts) to edit the menu."),
  picture: [reply("")[0], { kind: "screen", role: "bot", image: "menu.png", shown: true, text: "The breakfast menu" }, reply("Here it is.")[1]],
};
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAAAwUlEQVR42u3cMQ0AMAgAQbR0qgx8YKH+19ZDN8glr4BbgVg7NbgwAsACLMACLMACLMCABViABViABViAAQuwAAuwAAuwAAswYHUHrnM1OMCABViABViABViAAQuwAAuwAAuwAAMWYAEWYAEWYAEWYMBqD2z33+mKAAuwAAuwAAswYAEWYAEWYAEWYMACLMACLMACLMACDFiA5eO7nK4IsAALMGABFmABFmABFmDAAizAAizAAizAAgxYgAVYgAVYnz2gdkg5DMIO4AAAAABJRU5ErkJggg==", "base64");

function example(bot, messages, threadId) {
  const start = Date.now() - 10_000;
  const rows = messages.map((row, i) => ({ ...row, id: "row" + i, parentId: i ? "row" + (i - 1) : null, at: start + i * 1000 }));
  const snapshot = { kind: "snapshot", projection: {}, snapshotSequence: 1 };
  const links = [];
  // A completed ask is a tool item on the page. Let the normal presenter turn it into a sent message.
  const entries = rows.filter(row => row.kind === "text" || row.kind === "screen" || row.comm?.peer === "message" || messages === steps);
  screenHistory(threadId, entries.map(row => row.kind !== "activity" ? row :
    { ...row, kind: "screen", shown: true, image: "placeholder.png" })).prepend(snapshot);
  if (messages === steps) {
    const [start, work] = snapshot.projection.visibleTurnItems;
    Object.assign(work.item, { runId: start.item.runId, toolName: "read_file", input: { path: "menu.ts" }, output: { content: "Open" } });
  }
  if (messages === outgoing) {
    const item = snapshot.projection.visibleTurnItems[1].item;
    Object.assign(item, { toolName: "mcp__agents__ask_bot", input: { bot_id: recipient.id, message: rows[1].text },
      output: [{ type: "text", text: recipient.name + " replied:\n" + rows[2].text }] });
    presentHistory({ items: [item] }, { rows: () => rows, roster: () => bots, current: () => bot,
      link: (id, value) => links.push([id, value]) });
    assert.ok(item.output.sentMessage);
  }
  return { rows, projection: snapshot.projection, links };
}

function measure() {
  const frame = document.querySelector("iframe:not(.invisible)[data-t3-screen]");
  const root = frame?.contentDocument || document;
  const origin = frame?.getBoundingClientRect() || { x: 0, y: 0 };
  // The whole phone pane slides as the drawer closes.
  const left = document.querySelector("[data-phone-chat-page]")?.getBoundingClientRect().left ?? 0;
  const boxes = [];
  function record(kind, el, words = "", placeholder = false) {
    if (!el) throw Error("Missing " + kind);
    const r = el.getBoundingClientRect();
    const css = el.ownerDocument.defaultView.getComputedStyle(el);
    const style = placeholder ? getComputedStyle(el, "::placeholder") : css;
    const inside = el.ownerDocument !== document;
    const x = r.x - left + (inside ? origin.x : 0), y = r.y + (inside ? origin.y : 0);
    const box = placeholder
      ? [x + parseFloat(css.paddingLeft), y + parseFloat(css.paddingTop),
          r.width - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight), parseFloat(css.lineHeight)]
      : [x, y, r.width, r.height];
    const paint = [style.color, style.fontSize, style.fontWeight, style.lineHeight];
    if (kind !== "prompt") paint.push(style.backgroundColor, style.borderRadius);
    boxes.push({ kind, words: words.trim().replace(/\s+/g, " "), paint, box: box.map(n => Math.round(n * 10) / 10) });
  }
  const button = document.querySelector("[data-orbit-chat-focus-fallback]");
  const name = [...button.parentElement.querySelectorAll(".truncate")].find(el => el.offsetHeight);
  record("name", name, name.innerText);
  record("box", root.querySelector(frame ? "[data-chat-composer-main-surface]" : "[data-orbit-composer-frame]"));
  const prompt = frame ? [...root.querySelectorAll(".text-placeholder")].find(el => el.offsetHeight)
    : root.querySelector("[data-orbit-composer]");
  record("prompt", prompt, frame ? prompt.textContent : prompt.placeholder, !frame);
  const selector = frame ? "[data-user-message-bubble], [data-assistant-citation-source], blockquote"
    : "[data-orbit-message-content]:not(.contents), [data-assistant-citation-source], blockquote, [data-peer-body]";
  for (const el of root.querySelectorAll(selector)) {
    const content = el.querySelector(".chat-markdown, .chat-md") || el;
    record("row", el, content.innerText);
  }
  const work = root.querySelector('[data-timeline-row-kind="turn-fold"] button');
  if (work) record("work", work, work.innerText);
  const list = root.querySelector(frame ? ".messages-timeline-scroll" : "[data-orbit-transcript]");
  const parts = [
    ["code", "pre"], ["badge", ".chat-markdown-codeblock-header [data-pierre-icon]"],
    ["wrap", ".chat-markdown-codeblock-header [aria-pressed]"], ["copy", ".chat-markdown-codeblock-header button:last-child"],
    ["table", "table"], ["copy table", "[data-table-copy], .chat-markdown [data-slot=menu-trigger]"],
    ["file", "[data-file-link], a[data-spoken-file]"], ["icon", "[data-file-link] svg, a[data-spoken-file] svg"],
    ["picture", '[data-timeline-row-kind="sent-message"] img'],
    ["caption", '[data-image-caption], [data-timeline-row-kind="sent-message"] p:has(img) + p'],
  ];
  for (const [kind, target] of parts) {
    const el = list?.querySelector(target);
    if (el && root.defaultView.getComputedStyle(el).visibility !== "hidden") record(kind, el, el.innerText || el.dataset.pierreIcon || "");
  }
  for (const token of list?.querySelectorAll("pre.diffs .line > span") ?? []) record("syntax", token, token.textContent);
  for (const chip of list?.querySelectorAll("[data-wink-reactions] [data-message-reactions] button") ?? []) {
    const art = chip.querySelector("img[data-emoji]");
    record("reaction", chip, art?.getAttribute("src") ?? "");
    if (art) record("art", art, art.dataset.emoji);
  }
  return boxes;
}

const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
const failures = [];
async function compare(bot, messages, { width, locale, light, solo }) {
  const screen = await api("/api/t3/screen?botId=" + bot.id + "&chatId=" + bot.threadId);
  const data = example(bot, messages, screen.threadId);
  const phone = width === 390;
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 }, isMobile: phone, hasTouch: phone,
    locale, colorScheme: light ? "light" : "dark", serviceWorkers: "block" });
  let resume;
  const opening = new Promise(done => { resume = done; });
  try {
    await page.route("**/*", async route => {
      const target = new URL(route.request().url());
      if (target.origin !== url) return route.abort();
      const requestHeaders = { ...route.request().headers(), Authorization: headers.Authorization };
      if (target.pathname.endsWith("/menu.png")) return route.fulfill({ contentType: "image/png", body: picture });
      if (messages === steps && target.pathname === "/api/config" && route.request().method() === "GET") {
        const json = await api("/api/config");
        json.features = { ...json.features, showToolCalls: true };
        return route.fulfill({ json });
      }
      if (target.pathname === "/api/bots" && Number(target.searchParams.get("messages"))) {
        const json = await api(target.pathname + target.search);
        const subject = json.bots.find(row => row.id === bot.id);
        Object.assign(subject, { messages: data.rows, activeLeafId: data.rows.at(-1).id });
        if (solo) json.bots = [subject];
        json.bots.sort((a, b) => Number(a === subject) - Number(b === subject));
        return route.fulfill({ json });
      }
      if (target.pathname === screen.url) await opening;
      return route.continue({ headers: requestHeaders });
    });
    await page.addInitScript(({ path, projection, links, locale, light }) => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", locale);
      localStorage.setItem("omb-skin", light ? "precision-arcade-light" : "precision-arcade");
      if (location.pathname !== path) return;
      window.MessageEvent = class extends MessageEvent {
        constructor(type, options) {
          if (typeof options?.data === "string" && options.data.includes("visibleTurnItems")) {
            const packet = JSON.parse(options.data);
            for (const value of packet.values || []) {
              if (value.kind !== "snapshot") continue;
              Object.assign(value.projection, projection);
              document.winkRows = new Map(links);
            }
            options = { ...options, data: JSON.stringify(packet) };
          }
          super(type, options);
        }
      };
    }, { path: screen.url, projection: data.projection, links: data.links, locale, light });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    if (!solo) {
      const option = page.locator("aside").getByRole("button", { name: new RegExp("^" + bot.name + "\\b") }).first();
      await option.waitFor({ state: "attached" });
      if (phone && (await option.boundingBox())?.x < 0) await page.getByRole("button", { name: /^(Open bot list|봇 목록 열기)/ }).click();
      await option.click();
    }
    await page.waitForSelector('[data-mid="row0"], [data-mid="row1"]', { state: "attached" });
    if (messages === rich.code) {
      assert.match((await page.evaluate(measure)).find(row => row.kind === "code")?.words ?? "", /const menu/);
      await page.waitForSelector("[data-saved-chat] pre.diffs .line > span");
    }
    const saved = await page.evaluate(measure);
    resume();
    await page.waitForFunction(id => document.querySelector('iframe:not(.invisible)[data-t3-screen="' + id + '"]')
      ?.contentDocument.querySelector("[data-message-role]"), bot.id);
    const live = await page.evaluate(measure);
    if (messages === reactions) assert.deepEqual(saved.filter(item => item.kind === "art").map(item => item.words), ["👀", "🎉"]);
    const exampleName = messages === reactions ? "reaction" : Object.keys(rich).find(key => rich[key] === messages);
    const label = [exampleName ?? (messages === steps ? "work" : bot.name), width, locale, light ? "light" : "dark", solo ? "solo" : "peers"].join(" ");
    assert.ok(live.length >= (messages === outgoing ? 7 : 5), label);
    if (exampleName && !live.some(row => row.kind === exampleName)) failures.push({ label, missing: exampleName });
    if (messages === steps) assert.equal(live.find(row => row.kind === "work")?.words, locale === "en" ? "Worked for 1s" : "1초 동안 작업함");
    assert.match(live[2].words, locale === "en" ? /or @ a bot/ : /@로 봇/);
    if (live.length !== saved.length) failures.push({ label, saved, live });
    else live.forEach((row, i) => {
      const before = saved[i];
      if (before.kind !== row.kind || before.words !== row.words || before.paint.join() !== row.paint.join() ||
          row.box.some((value, j) => Math.abs(value - before.box[j]) > 1)) failures.push({ label, before, row });
    });
    console.log(label, failures.some(f => f.label === label) ? "FAIL" : "pass");
  } finally {
    resume();
    await page.close();
  }
}

try {
  for (const width of [1440, 390]) for (const locale of ["en", "ko"]) for (const light of [false, true]) {
    const options = { width, locale, light, solo: false };
    await compare(sender, outgoing, options);
    await compare(recipient, incoming, { ...options, solo: true });
    await compare(recipient, steps, options);
    if (locale === "en") await compare(recipient, reactions, options);
    if (locale === "en") for (const rows of Object.values(rich)) await compare(recipient, rows, options);
  }
  for (const fail of failures) console.log(JSON.stringify(fail));
  assert.equal(failures.length, 0);
} finally {
  await browser.close();
}
