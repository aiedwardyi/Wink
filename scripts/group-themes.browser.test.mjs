import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { createServer } from "vite";
import { expect, it } from "vitest";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { I18nProvider } from "@/lib/i18n";
  import { StoreProvider } from "@/state/store";
  import { ChatView } from "@/components/ChatView";
  import { GroupView } from "@/components/GroupView";
  import { JoinedRoomView } from "@/components/JoinedRoomView";
  import { applySkin, OFFERED_SKINS } from "@/lib/skins";
  import { applyGeometry } from "@/lib/geometry";
  import "@/styles.css";

  const me = { kind: "person", id: "me", name: "Guest" };
  const author = { kind: "bot", id: "b", name: "Helper", color: "blue" };
  const entries = [me, author].map((author, i) => ({
    id: "m" + i, seq: i + 1, author, text: i ? "**Reply**" : "Question", at: i + 1,
  }));
  const messages = entries.map(({ id, at, text }, i) => ({ id, kind: "text", role: i ? "bot" : "user", at, text }));
  messages.push({ id: "worker", at: 3, role: "bot", kind: "launch", text: "Launched check | Review", workerSessionId: "test" });
  const bot = { ...author, threadId: "direct", busy: true, activity: "working", workingThreadId: "direct", modelSelection: { instanceId: "test", model: "small" }, messages };
  const group = { id: "g", name: "Crew", threadId: "group", memberIds: [bot.id], setupCompletedAt: 1,
    defaultResponder: { kind: "everyone" }, messages: [messages[0], { ...messages[1], from: { ...author, botId: bot.id } }, messages[2]],
    room: { name: "Crew", joins: [], teamBots: [author], people: [], working: [{ id: bot.id, since: Date.now() }] } };
  const room = { roomId: "r", me, status: "joined", link: "live", entries, hasMore: false,
    working: group.room.working, state: { roomName: "Room", host: "Host", people: [me], bots: [author] } };
  window.fetch = async url => Response.json(String(url) === "/api/joined/rooms/r" ? { room } :
    String(url).startsWith("/api/bots?") ? { bots: [bot], groups: [group] } : { instances: [], rooms: [room], routines: [] });
  window.EventSource = class { close() {} };
  window.themes = OFFERED_SKINS.map(skin => skin.id);
  window.pick = (id, shape) => { applyGeometry(shape); applySkin(id); };
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider>
    <ChatView bot={bot} /><GroupView group={group} /><JoinedRoomView roomId="r" />
  </StoreProvider></I18nProvider>);
`;

it.skipIf(!process.env.PLAYWRIGHT)("uses the personal chat theme in groups and joined rooms", async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
  const cacheDir = mkdtempSync(join(tmpdir(), "room-looks-"));
  const vite = await createServer({
    configFile: false, cacheDir, resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "room-looks",
      resolveId(id) { if (id === "/room-looks.jsx") return id; },
      load(id) { if (id === "/room-looks.jsx") return entry; },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
  });
  let browser;
  try {
    await vite.listen();
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    const page = await browser.newPage({ reducedMotion: "reduce", viewport: { width: 1200, height: 900 } });
    const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    page.on("pageerror", error => console.error(error.message));
    await page.route("**/*", route => {
      const url = route.request().url();
      if (url === origin + "/check") return route.fulfill({ contentType: "text/html", body:
        '<!doctype html><div id="app"></div><script type="module" src="/room-looks.jsx"></script>' });
      return url.startsWith(origin + "/") ? route.continue() : route.abort();
    });
    await page.goto(origin + "/check");
    await page.waitForFunction(() => document.querySelectorAll('main [data-orbit-message="bot"]').length === 3);
    const errors = await page.evaluate(async () => {
      const errors = [];
      const [chat, ...rooms] = document.querySelectorAll("main");
      const properties = ["backgroundColor", "backgroundImage", "color", "borderRadius", "borderColor", "borderWidth",
        "borderStyle", "boxShadow", "fontFamily", "fontSize", "lineHeight", "padding", "outline", "outlineOffset"];
      const surfaces = {
        user: '[data-orbit-message="user"] [data-orbit-message-content]',
        bot: '[data-orbit-message="bot"] [data-orbit-message-content]',
        composer: "[data-orbit-composer-frame]", editor: "[data-orbit-composer]",
      };
      for (const id of window.themes) for (const shape of ["soft", "boxy"]) {
        window.pick(id, shape);
        document.activeElement.blur();
        await new Promise(requestAnimationFrame);
        for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
        const report = (i, reason) => errors.push([id, shape, ["group", "joined"][i], reason].join(" "));
        for (const [i, room] of rooms.entries()) {
          for (const [part, selector] of Object.entries(surfaces)) {
            const source = chat.querySelector(selector);
            const target = room.querySelector(selector);
            if (!source || !target) { report(i, "missing " + part); continue; }
            const expected = getComputedStyle(source);
            const actual = getComputedStyle(target);
            for (const prop of properties) if (actual[prop] !== expected[prop]) report(i, part + "." + prop);
            for (const edge of ["::before", "::after"]) {
              if (edge === "::before" && chat.dataset.scene === "snow") continue;
              if (getComputedStyle(source, edge).content !== getComputedStyle(target, edge).content) report(i, part + edge);
            }
            if (id === "precision" && !actual.fontFamily.includes("Atkinson Hyperlegible Next")) report(i, "font " + part);
          }
          const speaker = room.querySelector("[data-room-speaker]");
          if (!speaker || !speaker.getClientRects().length) report(i, "missing speaker");
          const label = getComputedStyle(chat.querySelector(".orbit-message-speaker"));
          if (speaker && label.display !== "none" && ["color", "fontSize", "fontFamily", "fontWeight", "letterSpacing", "textTransform"]
            .some(p => label[p] !== getComputedStyle(speaker)[p])) report(i, "speaker style");
          const user = getComputedStyle(room.querySelector(surfaces.user));
          const bot = getComputedStyle(room.querySelector(surfaces.bot));
          if (user.backgroundColor === bot.backgroundColor && user.borderColor === bot.borderColor &&
            getComputedStyle(room.querySelector(surfaces.user), "::before").content === getComputedStyle(room.querySelector(surfaces.bot), "::before").content) report(i, "indistinct user");
          if (id === "glass-waves" && [user, bot].some(s => s.backgroundColor.startsWith("rgba"))) report(i, "see-through bubble");
          if (getComputedStyle(room.querySelector("[data-orbit-message]")).borderBottomWidth !== "0px") report(i, "separator");
          const worker = room.querySelector("[data-worker-run] > button");
          if (i === 0 && (!worker || getComputedStyle(worker).borderBottomWidth !== "0px")) report(i, "worker separator");
          if (id === "multiplexer" && !room.querySelector(".term-status[data-term-window]")) report(i, "window");
          if (id === "logfile" && !room.querySelector('[data-log-level="info"]')) report(i, "log level");
          if (id === "modal") {
            const row = room.querySelector("[data-orbit-message]").parentElement;
            if (getComputedStyle(row, "::before").content !== "counter(modal-line)") report(i, "line number");
            // The counter reaches later siblings, but cannot escape their parent.
            let scope = room.querySelector("[data-orbit-transcript]");
            while (scope && !getComputedStyle(scope).counterReset.includes("modal-line")) scope = scope.parentElement;
            if (!scope?.parentElement.contains(room.querySelector("[data-orbit-composer-host]"))) report(i, "line total");
          }
          if (id === "logfile" && getComputedStyle(room.querySelector('[data-orbit-message="bot"] button.tabular-nums')).display !== "none") report(i, "duplicate timestamp");
          if (chat.querySelector("[data-orbit-transcript]") && getComputedStyle(room.querySelector("[data-orbit-transcript]")).isolation !==
            getComputedStyle(chat.querySelector("[data-orbit-transcript]")).isolation) report(i, "backdrop");
          if (chat.dataset.scene !== room.dataset.scene) report(i, "scene");
        }
      }
      return errors;
    });
    expect(errors, errors.length + " theme differences").toEqual([]);
  } finally {
    await browser?.close();
    await vite.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}, 120_000);
