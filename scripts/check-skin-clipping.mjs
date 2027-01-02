// Fails when a theme paints the message buttons, the time or the working mark past their row, where a settled row cuts them off:
//
//   node scripts/check-skin-clipping.mjs
//
// It runs in the app's own Electron and takes the themes from src/lib/skins.ts, so a new theme is always checked.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const script = fileURLToPath(import.meta.url);
const root = join(dirname(script), "..");

if (!process.versions.electron) {
  const temp = mkdtempSync(join(tmpdir(), "skin-clipping-"));
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  const run = spawnSync(require("electron"), [script, temp], { cwd: root, env, stdio: "inherit", timeout: 300_000, windowsHide: true });
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const LINES = [
  ["a bot message", "bot-line"], ["your message", "own-line"],
  ["a group message", "group-bot-line"], ["a person's group message", "group-their-line"], ["your group message", "group-own-line"],
  ["a team room message", "team-their-line"], ["your team room message", "team-own-line"],
];
// Each part sits in a settled row. A send made while a reply is still coming in settles the reply's row, working mark included.
const PARTS = [
  ...LINES.flatMap(([line, id]) => [
    ["the buttons on " + line, `[data-mid="${id}"] [data-message-hover-actions]`],
    ["the time on " + line, `[data-mid="${id}"] button.tabular-nums`],
  ]),
  ["the working mark in a chat", '[data-mid^="stream:chat"] [data-turn-mascot]'],
  ["the working mark in a group", '[data-mid^="stream:room"] [data-turn-mascot]'],
];

const entry = `
  import { useEffect } from "react";
  import { createRoot } from "react-dom/client";
  import { ChatView } from "@/components/ChatView";
  import { GroupView } from "@/components/GroupView";
  import { TeamRoomView } from "@/components/TeamRoomView";
  import { I18nProvider } from "@/lib/i18n";
  import { SKIN_IDS, applySkin } from "@/lib/skins";
  import { StoreProvider, useStore } from "@/state/store";
  import "@/styles.css";

  const at = Date.now();
  Date.now = () => at;
  const lines = (prefix, from) => [
    { id: prefix + "bot-line", role: "bot", text: "The draft is ready.", from },
    { id: prefix + "own-line", role: "user", text: "Check the dates too, please." },
    { id: prefix + "next-line", role: "user", text: "And the title.", sendId: prefix + "send", sendSeq: 1, sentAfterId: "stream:turn:" + prefix + "own-line" },
  ].map((line, i, all) => ({ kind: "text", at, parentId: all[i - 1]?.id ?? null, ...line }));
  const bot = { id: "bot", threadId: "chat", workingThreadId: "chat", name: "Atlas", title: "", description: "", color: "blue", busy: true, activity: "working",
    modelSelection: { instanceId: "engine", model: "model" }, messages: lines("") };
  const group = { id: "room", threadId: "room", name: "Launch", memberIds: ["bot"], busyBotId: "bot", defaultResponder: { kind: "everyone" }, bulletin: "", createdAt: at, setupCompletedAt: at,
    messages: [
      { id: "group-their-line", role: "user", kind: "text", at, text: "Here is my part.", author: { kind: "person", id: "person", name: "Robin" } },
      ...lines("group-", { botId: "bot", name: "Atlas", color: "blue" }),
    ] };
  const team = { id: "team", threadId: "team", name: "Crew", memberIds: [], hosted: { roomId: "team" }, defaultResponder: { kind: "everyone" }, bulletin: "", createdAt: at, setupCompletedAt: at,
    messages: [
      { id: "team-their-line", text: "The draft is ready.", author: { kind: "person", id: "person", name: "Robin" } },
      { id: "team-own-line", text: "Check the dates too, please.", author: { kind: "host", id: "host", name: "You" } },
      { id: "team-next-line", text: "And the title.", author: { kind: "host", id: "host", name: "You" } },
    ].map((line) => ({ role: "user", kind: "text", at, roomEntryId: line.id, ...line })) };

  let live;
  window.EventSource = class {
    constructor() { live = this; queueMicrotask(() => { this.onopen(); send({ kind: "hello", resumed: false, cursor: "s:0" }); }); }
    close() {}
  };
  window.fetch = async (url) => String(url).startsWith("/api/bots?") ? Response.json({ bots: [bot], groups: [group, team], computerControl: {} }) : new Response("{}", { status: 404 });
  const send = (frame) => live.onmessage({ data: JSON.stringify(frame), lastEventId: "" });

  function Page() {
    const { state } = useStore();
    const ready = state.connected && state.hydrated;
    useEffect(() => {
      if (ready) for (const threadId of ["chat", "room"]) {
        send({ kind: "runtime", event: { type: "turn.started", threadId, turnId: "turn" } });
        send({ kind: "runtime", event: { type: "content.delta", threadId, turnId: "turn", streamKind: "assistant_text", delta: "Looking now." } });
      }
    }, [ready]);
    return ready && <><ChatView bot={state.bots[0]} /><GroupView group={state.groups[0]} /><TeamRoomView group={state.groups[1]} /></>;
  }
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider><Page /></StoreProvider></I18nProvider>);

  const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  window.skins = SKIN_IDS;
  const settledRow = (part) => document.querySelector(part)?.closest("[data-settled] > *");
  window.ready = async (parts) => {
    const missing = () => parts.filter(([, part]) => !settledRow(part)).map(([name]) => name);
    while (missing().length) {
      if (performance.now() > 30_000) throw new Error("never on screen: " + missing().join(", "));
      await frame();
    }
  };
  window.show = async (skin) => {
    applySkin(skin);
    await frame();
    document.querySelectorAll("[data-compact-transcript]").forEach((list) => list.removeAttribute("data-compact-transcript"));
    await document.fonts.ready;
    await frame();
  };
  window.clip = async (on) => {
    document.documentElement.toggleAttribute("data-unclipped", !on);
    await frame();
  };
  const box = (element) => { const { left, top, right, bottom } = element.getBoundingClientRect(); return { left, top, right, bottom }; };
  // A theme may leave a part out: Logfile has no times.
  window.measure = (parts) => parts.filter(([, part]) => document.querySelector(part).checkVisibility()).map(([name, part]) => {
    const [found, row] = [document.querySelector(part), settledRow(part)];
    const [edges, list] = [box(row), box(row.closest("[data-orbit-transcript]"))];
    return {
      name, at: box(found), row: edges,
      shown: found.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && edges.top >= list.top && edges.bottom <= list.bottom,
      clipped: getComputedStyle(row).contentVisibility === "auto",
    };
  });
`;
// Only the parts are painted, so any difference is theirs. A scene can put any color behind a plate, so it becomes one no theme uses.
// The soft halos around bare text and icons are left out, and so are the time's digits: some fonts lean 1px out of the box.
const PART = "[data-settled] :is([data-message-hover-actions], [data-turn-mascot], button.tabular-nums:not(.invisible))";
const shell = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
  #app { display: grid; grid: 100vh / repeat(3, 1fr); }
  @media (max-width: 767px) { #app { grid: repeat(3, calc(100vh / 3)) / 1fr; } }
  *, *::before, *::after { animation: none !important; transition: none !important; }
  body * { visibility: hidden !important; }
  main, [data-orbit-transcript] { visibility: visible !important; }
  main[data-scene] { background: #f0f !important; }
  ${PART} { opacity: 1 !important; text-shadow: none !important; visibility: visible !important; }
  ${PART} * { filter: none !important; text-shadow: none !important; visibility: visible !important; }
  ${PART}:is(button) { -webkit-text-fill-color: transparent !important; }
  [data-unclipped] [data-settled] > * { content-visibility: visible !important; contain: layout style !important; }
</style><div id="app"></div><script type="module" src="/parts.jsx"></script></html>`;

const { app, BrowserWindow, nativeImage } = require("electron");
const temp = process.argv[2];
app.setPath("userData", join(temp, "profile"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("mute-audio");
app.commandLine.appendSwitch("force-prefers-reduced-motion");

async function serve() {
  const { createServer } = await import("vite");
  const { default: tailwindcss } = await import("@tailwindcss/vite");
  const vite = await createServer({
    configFile: false, root, cacheDir: join(temp, "vite"), logLevel: "error",
    resolve: { alias: { "@": join(root, "src") } },
    esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "skin-clipping",
      resolveId(id) { if (id === "/parts.jsx") return id; },
      load(id) { if (id === "/parts.jsx") return entry; },
      configureServer(server) {
        server.middlewares.use("/clipping", (_, response) => response.setHeader("content-type", "text/html").end(shell));
      },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
  });
  await vite.listen();
  return `http://127.0.0.1:${vite.httpServer.address().port}/clipping`;
}

/** The edge of a box a pixel lies furthest past, and by how much. */
function past({ left, top, right, bottom }, x, y) {
  return [["left", left - x], ["right", x + 1 - right], ["top", top - y], ["bottom", y + 1 - bottom]].reduce((a, b) => (b[1] > a[1] ? b : a));
}

/** What the clip took: changed pixels past a row's edge, each given to the part nearest to it. */
function cuts(on, off, parts) {
  const { width } = on.getSize();
  const [a, b] = [on.toBitmap(), off.toBitmap()];
  const found = new Map();
  for (let i = 0; i < a.length; i += 4) {
    if (a.readUInt32LE(i) === b.readUInt32LE(i)) continue;
    const [x, y] = [(i / 4) % width, Math.floor(i / 4 / width)];
    const part = parts.reduce((near, next) => (past(next.at, x, y)[1] < past(near.at, x, y)[1] ? next : near));
    const [side, depth] = past(part.row, x, y);
    if (depth <= 0) continue;
    const cut = `the ${side} of ${part.name}`;
    found.set(cut, Math.max(1, Math.round(depth), found.get(cut) ?? 0));
  }
  return [...found].map(([cut, depth]) => `${depth}px cut off ${cut}`);
}

async function check() {
  const url = await serve();
  const window = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  const page = window.webContents;
  page.on("console-message", ({ level, message }) => { if (level === "error") console.error(message); });
  const run = (code) => page.executeJavaScript(code);
  const parts = JSON.stringify(PARTS);
  const failures = [];
  const seen = new Set();
  let skins = [];
  // Electron crashes when the size is set before any page has loaded.
  await page.loadURL("about:blank");
  page.debugger.attach();
  page.setFrameRate(240);
  for (const [view, width, height] of [["desktop", 1440, 1000], ["phone", 390, 3000]]) {
    await page.debugger.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: view === "phone" });
    await page.loadURL(url);
    await run(`ready(${parts})`);
    skins = await run("skins");
    if (!skins.length) throw new Error("src/lib/skins.ts lists no themes");
    const shoot = async (clipped) => {
      await run(`clip(${clipped})`);
      return (await page.debugger.sendCommand("Page.captureScreenshot", { format: "png", optimizeForSpeed: true })).data;
    };
    for (const skin of skins) {
      await run(`show(${JSON.stringify(skin)})`);
      const on = await shoot(true);
      const measured = await run(`measure(${parts})`);
      for (const { name, shown, clipped } of measured) {
        if (!shown || !clipped) throw new Error(`${skin} (${view}): ${name}: ${shown ? "its row is not clipped" : "not on screen"}, so this check cannot see a cut`);
        seen.add(name);
      }
      const off = await shoot(false);
      if (on === off) continue;
      if (on !== await shoot(true)) throw new Error(`${skin} (${view}): the page changed between two pictures of the same state`);
      const [a, b] = [on, off].map((data) => nativeImage.createFromBuffer(Buffer.from(data, "base64")));
      for (const cut of cuts(a, b, measured)) failures.push(`${skin} (${view}): ${cut}`);
    }
  }
  const unseen = PARTS.filter(([name]) => !seen.has(name));
  if (unseen.length) throw new Error("no theme shows " + unseen.map(([name]) => name).join(", "));
  if (!failures.length) return console.log(`Row clipping cuts nothing in ${skins.length} themes.`);
  console.error(failures.join("\n"));
  console.error("\nA settled message row cuts off everything painted past its edge. Keep the plate inside the row: paint it on the element itself and make room with padding, like sky-palace in src/styles.css.");
  process.exitCode = 1;
}

app.whenReady().then(check).then(() => process.exitCode ?? 0, (error) => (console.error(error), 1)).then((code) => app.exit(code));
