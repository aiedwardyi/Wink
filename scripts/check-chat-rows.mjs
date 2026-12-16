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

function example(bot, messages, threadId) {
  const rows = messages.map((row, i) => ({ ...row, id: "row" + i, parentId: i ? "row" + (i - 1) : null, at: Date.now() + i }));
  const snapshot = { kind: "snapshot", projection: {}, snapshotSequence: 1 };
  const links = [];
  // A completed ask is a tool item on the page. Let the normal presenter turn it into a sent message.
  const entries = rows.filter(row => row.kind === "text" || row.comm?.peer === "message");
  screenHistory(threadId, entries.map(row => row.kind === "text" ? row :
    { ...row, kind: "screen", shown: true, image: "placeholder.png" })).prepend(snapshot);
  if (bot === sender) {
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
  const doc = document;
  const frame = doc.querySelector("iframe:not(.invisible)[data-t3-screen]");
  const root = frame?.contentDocument || doc;
  const origin = frame?.getBoundingClientRect() || { x: 0, y: 0 };
  const boxes = frame ? "[data-user-message-bubble], [data-assistant-citation-source], blockquote"
    : "[data-orbit-message-content]:not(.contents), [data-assistant-citation-source], blockquote, [data-peer-body]";
  return [...root.querySelectorAll(boxes)].map(el => {
    const rect = el.getBoundingClientRect(), css = root.defaultView.getComputedStyle(el);
    const content = el.querySelector(".chat-markdown, .chat-md") || el;
    return { words: content.innerText.trim().replace(/\s+/g, " "), style: [css.fontSize, css.lineHeight, css.backgroundColor, css.borderRadius],
      box: [origin.x + rect.x, origin.y + rect.y, rect.width, rect.height] };
  });
}

const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
try {
  const failures = [];
  for (const [bot, messages] of [[sender, outgoing], [recipient, incoming]]) {
    const screen = await api("/api/t3/screen?botId=" + bot.id);
    const data = example(bot, messages, screen.threadId);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    let resume;
    const opening = new Promise(done => { resume = done; });
    await page.route("**/*", async route => {
      const target = new URL(route.request().url());
      if (target.origin !== url) return route.abort();
      const requestHeaders = { ...route.request().headers(), Authorization: headers.Authorization };
      if (target.pathname === "/api/bots" && Number(target.searchParams.get("messages"))) {
        const json = await api(target.pathname + target.search);
        const subject = json.bots.find(row => row.id === bot.id);
        Object.assign(subject, { messages: data.rows, activeLeafId: data.rows.at(-1).id });
        json.bots.sort((a, b) => Number(a === subject) - Number(b === subject));
        return route.fulfill({ json });
      }
      if (target.pathname === screen.url) await opening;
      return route.continue({ headers: requestHeaders });
    });
    await page.addInitScript(({ path, projection, links }) => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", "en");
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
    }, { path: screen.url, projection: data.projection, links: data.links });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.locator("aside").getByRole("button", { name: new RegExp("^" + bot.name + "\\b") }).first().click();
    await page.waitForSelector('[data-mid="row0"], [data-mid="row1"]', { state: "attached" });
    const saved = await page.evaluate(measure);
    resume();
    await page.waitForFunction(id => document.querySelector('iframe:not(.invisible)[data-t3-screen="' + id + '"]')
      ?.contentDocument.querySelector("[data-message-role]"), bot.id);
    const live = await page.evaluate(measure);
    assert.ok(live.length >= (bot === sender ? 4 : 2));
    const same = saved.length === live.length && live.every((row, i) =>
      row.words === saved[i].words && row.style.join() === saved[i].style.join() &&
      row.box.every((value, j) => Math.abs(value - saved[i].box[j]) <= 1));
    if (!same) failures.push({ direction: bot.name, saved, live });
    await page.close();
  }
  assert.deepEqual(failures, []);
  console.log("Both bot conversations match.");
} finally {
  await browser.close();
}
