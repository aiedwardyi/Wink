// Plays the moves only a real browser makes on every chat: the scrollbar, marking text, and rows whose height is a guess until they are drawn.
import { createRequire } from "node:module";
import { appendFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "vite";

/** Every number a run saw, also of the green ones. */
const seen = (...what) => { if (process.env.SEEN) appendFileSync(process.env.SEEN, what.join(" ") + "\n"); };

const entry = `
  import { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { ChatView } from "@/components/ChatView";
  import { GroupView } from "@/components/GroupView";
  import { JoinedRoomView } from "@/components/JoinedRoomView";
  import { noteJoinedFrame } from "@/lib/joined-rooms";
  import { I18nProvider } from "@/lib/i18n";
  import { StoreProvider, useStore } from "@/state/store";
  import "@/styles.css";

  window.noteJoinedFrame = noteJoinedFrame;
  function Live() {
    const { state } = useStore();
    const [away, setAway] = useState(false);
    window.leave = setAway;
    if (away) return null;
    if (window.road === "group") return state.groups[0] ? <GroupView group={state.groups[0]} /> : null;
    if (window.road === "joined") return <JoinedRoomView roomId="r1" />;
    return state.bots[0] ? <ChatView bot={state.bots[0]} /> : null;
  }
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider><Live /></StoreProvider></I18nProvider>);
`;
const shell = '<!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0"><div style="display:flex;flex-direction:column;height:100dvh" id="app"></div><script type="module" src="/check.jsx"></script></body></html>';

/** The server the page talks to, inside the page: made-up lines, one live stream. */
const world = ({ road, count, page, vote, live }) => {
  window.road = road;
  if (live) localStorage.setItem("omb-reply-style", "live");
  const words = (n) => `Line ${n}. ` + Array.from({ length: 1 + (n * 7) % 9 }, (_, p) => `Part ${p} says what the shop does on this day, who is there and what is on the menu, in plain words.`).join("\n\n");
  const lines = Array.from({ length: count }, (_, n) => ({ n, text: words(n) }));
  if (live) Object.assign(lines.at(-1), { mine: true, text: "What is on the menu?" });
  const message = ({ n, text, mine, sendId, replyTo }) => ({ id: `m${n}`, parentId: n ? `m${n - 1}` : undefined, at: n + 1, role: (mine ?? n % 6 === 0) ? "user" : "bot", kind: "text", text, sendId, replyTo, ...(road === "group" && !(mine ?? n % 6 === 0) ? { from: { botId: "a", name: "Scout", color: "blue" } } : {}) });
  // a question to everyone with two answers folded into its card, as the newest thing in the chat
  const [ask, ...said] = vote ? [count - 3, count - 2, count - 1] : [];
  const seats = [{ botId: "b1", name: "Atlas", engine: "codex" }, { botId: "b2", name: "Juno", engine: "codex" }];
  const card = { id: `m${ask}`, council: { seats }, answers: said.map((n, i) => ({ id: `m${n}`, botId: seats[i].botId, vote: { pick: "train", decision: "Train", reason: "Train is fine." } })) };
  if (vote) said.forEach((n, i) => Object.assign(lines[n], { text: "**Train**\n\n" + words(8) + "\n\n" + words(8), bot: seats[i] }));
  const entryOf = ({ n, text, mine, bot }) => n === ask ? { seq: n + 1, id: `m${n}`, at: n + 1, text: "@everyone train or bus?", author: { kind: "host", id: "host", name: "Ari" }, card }
    : bot ? { seq: n + 1, id: `m${n}`, at: n + 1, text, author: { kind: "bot", id: bot.botId, name: bot.name } } : ({ seq: n + 1, id: `m${n}`, at: n + 1, text, author: mine ? { kind: "person", id: "me", name: "Kim" } : { kind: "bot", id: "b1", name: "Scout" } });
  const threadId = road === "group" ? "task-a" : "thread-a";
  const sources = [];
  window.EventSource = class { constructor() { sources.push(this); } close() {} addEventListener() {} };
  const tell = (frame) => sources.at(-1).onmessage({ data: JSON.stringify(frame), lastEventId: "" });
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const sent = window.sent = [];
  window.fetch = async (url, init) => {
    const at = new URL(String(url), location.href);
    if (init?.method === "POST") sent.push([at.pathname, init.body]);
    if (at.pathname === "/api/bots") {
      const messages = lines.slice(-200).map(message);
      const hasMore = lines.length > 200;
      return json({
        bots: [{ id: "a", threadId: "thread-a", name: "Scout", title: "", description: "", notifications: false, color: "blue", unread: false, busy: live, activity: live ? "working" : "idle", modelSelection: { instanceId: "inst", model: "m" }, messages: road === "chat" ? messages : [], hasMore: road === "chat" && hasMore }],
        groups: [{ id: "group", threadId: "task-a", name: "Room", memberIds: ["a"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: live && road === "group" ? "a" : undefined, messages: road === "group" ? messages : [], hasMore: road === "group" && hasMore }],
        computerControl: {},
      });
    }
    if (at.pathname === `/api/threads/${threadId}/messages`) {
      const end = lines.findIndex((line) => `m${line.n}` === at.searchParams.get("before"));
      const start = Math.max(0, end - 200);
      return json({ messages: lines.slice(start, end).map(message), hasMore: start > 0 });
    }
    if (at.pathname === "/api/joined/rooms/r1/older") return json({ more: true });
    if (at.pathname === "/api/joined/rooms/r1") {
      const from = at.searchParams.get("from");
      const start = from ? Number(from) - 1 : Math.max(0, lines.length - Number(at.searchParams.get("limit") ?? page));
      return json({ room: { roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Kim" }, state: { roomName: "Room", host: "Ari", people: [], bots: [{ id: "b1", name: "Scout", color: "blue", owner: "host" }] }, entries: lines.slice(start).map(entryOf), hasMore: start > 0 } });
    }
    return new Promise(() => {});
  };
  const frame = () => new Promise(requestAnimationFrame);
  const pane = () => document.querySelector("[data-orbit-transcript]");
  /** Resolves once the chat's place and height are the same for ten frames; one that never rests is a fault of its own. */
  const still = async () => {
    const places = [];
    for (let same = 0; same < 10;) {
      await frame();
      places.push(`${pane()?.scrollTop} of ${pane()?.scrollHeight}`);
      same = places.at(-1) === places.at(-2) ? same + 1 : 0;
      if (places.length > 600) throw new Error("the chat never rests: " + places.slice(-6).join(", "));
    }
  };
  /** What a line says; in a group its writer's name stands above it as a box of its own. */
  const body = (row) => (getComputedStyle(row).display === "contents" ? row.lastElementChild : row);
  /** The line in the middle of the screen and where its top stands. */
  const spot = () => {
    const box = pane().getBoundingClientRect();
    for (const row of pane().querySelectorAll("[data-mid]")) {
      const at = body(row).getBoundingClientRect();
      if (at.bottom > box.top + box.height / 2) return { id: row.dataset.mid, top: Math.round(at.top - box.top) };
    }
  };
  Object.assign(window, {
    frame, pane, still, spot, body, lines,
    below: () => Math.round(pane().scrollHeight - pane().scrollTop - pane().clientHeight),
    /** An answer that grows piece by piece and settles; every painted size is read after the chat had its turn with it. */
    streamed: async () => {
      const n = lines.length, turnId = "turn-1", read = body(pane().querySelector(`[data-mid="${below() < 2 ? "m" + (n - 1) : spot().id}"]`));
      const painted = [];
      const watch = new ResizeObserver(() => painted.push([below(), Math.round(read.getBoundingClientRect().top), pane().querySelectorAll("[data-mid]").length]));
      for (const child of pane().children) watch.observe(child);
      const event = (type, more = {}) => tell({ kind: "runtime", event: { type, threadId, turnId, createdAt: Date.now(), ...more } });
      event("turn.started");
      const pieces = Array.from({ length: 60 }, (_, i) => i % 6 === 5 ? "\n\n" : `piece ${i} of the answer about the shop and its menu `);
      for (const delta of pieces) { event("content.delta", { streamKind: "assistant_text", delta }); await frame(); await frame(); }
      lines.push({ n, text: pieces.join(""), mine: false });
      tell({ kind: "message", threadId, message: { ...message(lines[n]), turnId } });
      event("turn.completed", { state: "completed" });
      tell({ kind: "bot", bot: { id: "a", busy: false, activity: "idle" } });
      if (road === "group") tell({ kind: "group", group: { id: "group", busyBotId: null } });
      await still();
      watch.disconnect();
      return painted;
    },
    link: (up) => sources.at(-1)[up ? "onopen" : "onerror"](),
    hello: () => { link(true); tell({ kind: "hello", resumed: false, cursor: "c" + sources.length }); },
    arrive: async (line = {}) => {
      const next = { n: lines.length, text: words(lines.length + 4), mine: false, ...line };
      lines.push(next);
      if (road === "joined") window.noteJoinedFrame("r1");
      else tell({ kind: "message", threadId, message: message(next) });
      if (!pane()) return;
      while (!pane().querySelector(`[data-mid="m${next.n}"]`) && below() < 100) await frame();
      await still();
    },
    /** Opens the chat again, built anew; how far from its end each painted frame shows it. */
    comeBack: async () => {
      const painted = [];
      leave(false);
      while (painted.length < 40) {
        await frame();
        // a new observer is told in this same frame, after the chat's own had its turn and before the paint
        if (pane()?.querySelector("[data-mid]")) await new Promise((told) => { const look = new ResizeObserver(() => { painted.push(below()); look.disconnect(); told(); }); look.observe(pane()); });
      }
      return painted;
    },
  });
};

describe.skipIf(!process.env.PLAYWRIGHT)("the screen moves only when the person moves it, in a real browser", { timeout: 150_000 }, () => {
  let root, vite, browser, origin;
  const engine = process.env.ENGINE ?? "chromium";
  // Safari's engine draws a frame slowly without a screen
  const turns = engine === "webkit" ? 15 : 40;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "every-chat-"));
    vite = await createServer({
      configFile: false, cacheDir: process.env.VITE_CACHE ?? join(root, "vite"), resolve: { alias: { "@": resolve("src") } }, esbuild: { jsx: "automatic" }, logLevel: "error",
      plugins: [tailwindcss(), {
        name: "every-chat",
        resolveId(id) { if (id === "/check.jsx") return id; },
        load(id) { if (id === "/check.jsx") return entry; },
        configureServer(vite) {
          vite.middlewares.use((req, res, next) => {
            if (req.url !== "/check") return next();
            res.setHeader("content-type", "text/html");
            res.end(shell);
          });
        },
      }],
      server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
      optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
    });
    await vite.listen();
    origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    const playwright = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    browser = await playwright[engine].launch({
      headless: true, ...(process.env.BROWSER ? { executablePath: process.env.BROWSER } : {}),
      ...(engine === "chromium" ? { args: ["--mute-audio"], ignoreDefaultArgs: ["--hide-scrollbars"] } : {}),
    });
    seen(engine, browser.version());
  }, 90_000);
  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function open(road, { count = 60, page = 200, phone = false, vote = false, live = false } = {}) {
    const tab = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: phone, hasTouch: phone, reducedMotion: "reduce" });
    tab.setDefaultTimeout(30_000);
    if (process.env.SHOW) tab.on("pageerror", (error) => console.log("page:", error.message));
    await tab.route("**/*", (route) => (route.request().url().startsWith(origin + "/") ? route.continue() : route.abort()));
    await tab.addInitScript(world, { road, count, page, vote, live });
    await tab.goto(origin + "/check", { timeout: 140_000 });
    // tries a cure without touching the product
    if (process.env.CSS) await tab.addStyleTag({ content: process.env.CSS });
    await tab.evaluate(async (joined) => { while (!window.hello) await new Promise(requestAnimationFrame); for (;;) { try { joined ? link(true) : hello(); break; } catch { await frame(); } } }, road === "joined");
    await tab.waitForFunction(() => window.pane?.()?.querySelector("[data-mid]")).catch(async (error) => {
      seen("page", await tab.evaluate(() => JSON.stringify([innerWidth, Boolean(pane()), pane()?.clientHeight, pane()?.scrollHeight, document.getElementById("app").innerText.slice(0, 200)])));
      throw error;
    });
    // a long 1:1 chat draws its newest ten lines first and the rest right after; a phone starts with four
    expect(await tab.evaluate(async (rows) => { while (pane().querySelectorAll("[data-mid]").length < rows) await frame(); await still(); return below(); }, vote ? 1 : phone ? 4 : Math.min(count, 40))).toBeLessThan(2);
    return tab;
  }

  /** What the page shows after a new answer landed: it must be what the person left. */
  async function lands(tab, name) {
    await tab.evaluate(() => still());
    const before = await tab.evaluate(() => ({ below: below(), ...spot() }));
    await tab.evaluate(() => arrive());
    const after = await tab.evaluate(() => ({ below: below(), ...spot() }));
    seen(name, JSON.stringify({ before, after }));
    await tab.close();
    expect(before.below).toBeGreaterThan(100);
    expect([after.id, after.top]).toEqual([before.id, before.top]);
  }
  /** Where the line the person looks at went, against where their hand took it. */
  const off = (tab, moved) => tab.evaluate((moved) => {
    const row = pane().querySelector('[data-mid="' + mark.id + '"]');
    return row ? Math.round(body(row).getBoundingClientRect().top - pane().getBoundingClientRect().top) - mark.top - moved : null;
  }, moved);
  const mark = async (tab) => expect(await tab.evaluate(() => (window.mark = spot()) ? "a line in the middle" : `none at ${pane().scrollTop} of ${pane().scrollHeight}, ${pane().querySelectorAll("[data-mid]").length} rows`)).toBe("a line in the middle");
  const room = (tab) => tab.evaluate(() => pane().scrollTop);
  const edge = (tab) => tab.evaluate(() => { const at = pane().getBoundingClientRect(); return { left: at.left, top: at.top, bottom: at.bottom, right: at.right, bar: pane().offsetWidth - pane().clientWidth, screens: +(pane().scrollHeight / pane().clientHeight).toFixed(1), rail: Boolean(document.querySelector("[data-rail-bar]")) }; });
  const roads = [["chat, short", "chat", 4], ["chat, long", "chat", 40], ["group", "group", 40], ["joined", "joined", 40]].filter(([name]) => !process.env.ROAD || name.startsWith(process.env.ROAD));

  describe.each(roads)("%s", (name, road, count) => {
    it("stays where the scrollbar left it", async (ctx) => {
      const tab = await open(road, { count });
      const at = await edge(tab);
      seen(name, JSON.stringify(at));
      if (!at.bar) { await tab.close(); return ctx.skip(); }
      await tab.mouse.move(at.right - 4, at.bottom - 40);
      await tab.mouse.down();
      await tab.mouse.move(at.right - 4, at.bottom - 290, { steps: 10 });
      await tab.mouse.up();
      await lands(tab, name + ", scrollbar");
    });

    it("stays where marking text left it", async () => {
      const tab = await open(road, { count });
      const at = await edge(tab);
      const text = await tab.evaluate(() => { const box = pane().getBoundingClientRect(); const p = [...pane().querySelectorAll("p")].findLast((el) => el.getBoundingClientRect().top < box.top + box.height / 2).getBoundingClientRect(); return { x: p.left + 60, y: p.top + 8 }; });
      await tab.mouse.move(text.x, text.y);
      await tab.mouse.down();
      await tab.mouse.move(text.x, at.top + 20, { steps: 5 });
      await tab.mouse.move(text.x, Math.max(1, at.top - 10), { steps: 5 });
      await tab.waitForFunction(() => below() > 400, null, { timeout: 15_000 });
      await tab.mouse.up();
      await lands(tab, name + ", marking text");
    });

    // a joined group gets an answer in one piece
    (road === "joined" ? it.skip : it).each([["at its end", 0], ["further up", -400]])("neither pushes nor flickers while an answer streams in and settles, read %s", async (place, turn) => {
      const tab = await open(road, { count, live: true });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      if (turn) await tab.mouse.wheel(0, turn);
      await tab.evaluate(() => still());
      const painted = await tab.evaluate(() => streamed());
      await tab.close();
      // at the end the chat goes up line by line and never back; further up it stands
      const away = painted.filter(([below]) => !turn && below > 1).length;
      const back = painted.filter(([, top], i) => i && (turn ? Math.abs(top - painted[0][1]) > 1 : top > painted[i - 1][1] + 1)).length;
      const lost = painted.filter(([, , rows], i) => i && rows < painted[i - 1][2]).length;
      seen(name, "streamed answer, read", place, JSON.stringify({ sizes: painted.length, away, back, lost }), JSON.stringify(painted.slice(0, 5)), JSON.stringify(painted.slice(-5)));
      expect(painted.length).toBeGreaterThan(8);
      expect({ away, back, lost }).toEqual({ away: 0, back: 0, lost: 0 });
    });

    it("moves by what the wheel turned, no more, while rows above get their real height", async () => {
      const tab = await open(road, { count: count < 10 ? 12 : 200 });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      const jumps = [];
      for (let turn = 0; turn < turns && await room(tab) > 130; turn++) {
        await mark(tab);
        await tab.mouse.wheel(0, -120);
        await tab.evaluate(() => still());
        jumps.push(await off(tab, 120));
      }
      seen(name, "wheel up, px off per turn", JSON.stringify(jumps));
      await tab.close();
      expect(jumps.filter((px) => px === null || Math.abs(px) > 3)).toEqual([]);
    });

    it("moves by what the finger moved, no more, on a phone", async (ctx) => {
      if (count < 10) return ctx.skip();
      const tab = await open(road, { count: 200, phone: true });
      const jumps = [];
      for (let swipe = 0; swipe < 15; swipe++) {
        await mark(tab);
        // a finger that goes down the screen by 400 px in ten steps
        await tab.evaluate(async () => {
          const touch = (type, y) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
            Object.defineProperty(event, "changedTouches", { value: [{ clientX: 100, clientY: y }] });
            pane().querySelector("[data-mid] > *").dispatchEvent(event);
          };
          touch("touchstart", 200);
          window.moved = 0;
          for (let step = 1; step <= 10; step++) {
            touch("touchmove", 200 + step * 40);
            const from = pane().scrollTop;
            pane().scrollTop -= 40;
            moved += from - pane().scrollTop;
            await frame();
          }
          touch("touchend", 600);
          await still();
        });
        jumps.push(await off(tab, await tab.evaluate(() => moved)));
      }
      seen(name, "finger on a phone, px off per swipe of 400", JSON.stringify(jumps), await tab.evaluate(() => pane().querySelectorAll("[data-mid]").length + " rows"));
      await tab.close();
      // the step in which older lines come in, or the chat still follows its end, may go missing: 40 px
      expect(jumps.filter((px) => px === null || Math.abs(px) > 41)).toEqual([]);
    });

    it("moves by what the wheel turned on the way back down", async (ctx) => {
      if (count < 10) return ctx.skip();
      const tab = await open(road, { count: 400 });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      while (await tab.evaluate(() => Number(spot().id.slice(1)) > 250)) {
        await tab.mouse.wheel(0, -4000);
        await tab.evaluate(() => still());
      }
      const jumps = [];
      for (let turn = 0; turn < 150 && await tab.evaluate(() => below() > 700); turn++) {
        await mark(tab);
        await tab.mouse.wheel(0, 600);
        await tab.evaluate(() => still());
        jumps.push(await off(tab, -600));
      }
      const end = await tab.evaluate(() => Number([...pane().querySelectorAll("[data-mid]")].at(-1).dataset.mid.slice(1)));
      seen(name, "wheel down, px off per turn", JSON.stringify(jumps), "last line", end);
      await tab.close();
      expect(jumps.filter((px) => px !== null && Math.abs(px) > 3)).toEqual([]);
      expect(end).toBe(399);
    });

    it("keeps the line being read when a pane opens beside the chat", async () => {
      const tab = await open(road, { count: count < 10 ? 12 : 200 });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      for (let turn = 0; turn < 12; turn++) { await tab.mouse.wheel(0, -500); await tab.evaluate(() => still()); }
      const before = await tab.evaluate(() => ({ ...spot(), top0: pane().scrollTop }));
      await tab.setViewportSize({ width: 820, height: 800 });
      await tab.evaluate(() => still());
      const narrow = await tab.evaluate(() => spot());
      await tab.setViewportSize({ width: 1280, height: 800 });
      await tab.evaluate(() => still());
      const after = await tab.evaluate(() => spot());
      seen(name, "pane opens and closes", JSON.stringify({ before, narrow, after }));
      await tab.close();
      const n = (row) => Number(row.id.slice(1));
      expect(Math.abs(n(narrow) - n(before))).toBeLessThanOrEqual(1);
      expect(Math.abs(n(after) - n(before))).toBeLessThanOrEqual(1);
    });

    it("stays while the connection drops and comes back", async () => {
      const tab = await open(road, { count: count < 10 ? 12 : 200 });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      for (let turn = 0; turn < 3; turn++) { await tab.mouse.wheel(0, -500); await tab.evaluate(() => still()); }
      const { id } = await tab.evaluate(() => spot());
      const top = () => tab.evaluate(async (id) => { await still(); return Math.round(body(pane().querySelector('[data-mid="' + id + '"]')).getBoundingClientRect().top); }, id);
      const sign = (shown) => tab.waitForFunction((shown) => [...document.querySelectorAll("[role=status]")].some((el) => el.textContent.includes("Reconnecting")) === shown, shown);
      const before = await top();
      await tab.evaluate(() => link(false));
      await sign(true);
      const gone = await top();
      await tab.evaluate(() => link(true));
      await sign(false);
      const back = await top();
      seen(name, "connection drops and comes back", JSON.stringify({ before, gone, back }));
      await tab.close();
      expect(Math.max(Math.abs(gone - before), Math.abs(back - before))).toBeLessThan(2);
    });

    it("shows its newest line after a look at another chat, from the first frame on", async () => {
      const tab = await open(road, { count: count < 10 ? 12 : 200 });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      for (let turn = 0; turn < 3; turn++) { await tab.mouse.wheel(0, -500); await tab.evaluate(() => still()); }
      const left = await tab.evaluate(() => below());
      const painted = await tab.evaluate(async () => { leave(true); while (pane()) await frame(); for (let i = 0; i < 3; i++) await arrive(); return comeBack(); });
      const last = await tab.evaluate(() => [...pane().querySelectorAll("[data-mid]")].at(-1).dataset.mid === "m" + (lines.length - 1));
      seen(name, "another chat and back", JSON.stringify({ left, last }), JSON.stringify(painted));
      await tab.close();
      expect(left).toBeGreaterThan(100);
      expect(last).toBe(true);
      expect(painted.filter((px) => px > 1)).toEqual([]);
    });

    it("stays through a new connection, far back in the chat", async (ctx) => {
      if (count < 10) return ctx.skip();
      const tab = await open(road, { count: 700 });
      const at = await edge(tab);
      await tab.mouse.move((at.left + at.right) / 2, (at.top + at.bottom) / 2);
      // up to a line older than the 200 a new connection brings
      while (await tab.evaluate(() => Number(spot().id.slice(1)) > 420)) {
        await tab.mouse.wheel(0, -4000);
        await tab.evaluate(() => still());
      }
      const before = await tab.evaluate(() => ({ below: below(), ...spot() }));
      await tab.evaluate(async () => { if (window.road === "joined") noteJoinedFrame(null); else hello(); for (let i = 0; i < 30; i++) await frame(); await still(); });
      const after = await tab.evaluate(() => ({ below: below(), ...spot() }));
      seen(name, "new connection far back", JSON.stringify({ before, after }));
      await tab.close();
      expect([after.id, after.top]).toEqual([before.id, before.top]);
    });
  });

  it.each([["a PC", false], ["a phone", true]])("keeps an answer opened inside a vote card where it opened, in a joined group on %s", async (name, phone) => {
    const tab = await open("joined", { count: 20, vote: true, phone });
    const top = () => tab.evaluate(() => Math.round(document.querySelector(".council-answer").getBoundingClientRect().top - pane().getBoundingClientRect().top));
    await tab.locator('[data-seat][aria-label*="Atlas"]').click();
    await tab.evaluate(() => still());
    const opened = await top();
    await tab.evaluate(() => arrive());
    const after = await top();
    seen("joined, vote card on", name, JSON.stringify({ opened, after, high: await tab.evaluate(() => pane().clientHeight) }));
    await tab.close();
    expect(after).toBe(opened);
  });
});
