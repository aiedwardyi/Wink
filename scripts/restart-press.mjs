// A made-up PC behind a made-up relay for the restart press. Every part is the real one, only closing and starting the app is counted instead.
import childProcess, { fork, spawn } from "node:child_process";
import dns from "node:dns";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const me = fileURLToPath(import.meta.url);
const root = dirname(dirname(me));
const load = (file) => import(/* @vite-ignore */ pathToFileURL(join(root, file)).href);
let shops = 0;
const roles = { relay: beRelay, desk: beDesk, server: besideServer };
await roles[process.env.RESTART_PRESS]?.();

/** Only the clock on the wall: nothing here counts elapsed time over a sleep. */
function later(ms) {
  const { now } = Date;
  Date.now = () => now() + ms;
}

function standStill(file) {
  const nap = new Int32Array(new SharedArrayBuffer(4));
  while (existsSync(file)) Atomics.wait(nap, 0, 0, 20);
}

async function beRelay() {
  // Only the visitor counts read this library, and only the relay box has it.
  registerHooks({ resolve: (name, context, next) => (name === "mmdb-lib" ? { url: "data:text/javascript,export class Reader {}", shortCircuit: true } : next(name, context)) });
  const { startRelay, ticketFor } = await load("relay/test/fixtures.ts");
  const store = await load("server/phone-relay/store.ts");
  // All of these PCs and pages share one address, which the relay would hold back.
  const relay = await startRelay({ limits: { controlAuthPerIpPerMin: 1_000, connPerIpPerSec: 1_000, connPerIpBurst: 1_000 } });
  process.on("message", async ({ data, tail }) => {
    const identity = store.loadOrCreateIdentity(data);
    store.writeTicket(data, ticketFor(identity, relay.operator));
    const host = identity.label + "." + relay.base;
    const leaf = await relay.ca.issue(host);
    store.writeCert(data, leaf.key, leaf.cert);
    process.send({ host, seal: await relay.ca.issue(tail) });
  });
  process.once("disconnect", () => void relay.close().finally(() => process.exit()));
  process.send({ port: relay.port, base: relay.base, ca: relay.ca.certPem });
}

/** The desktop part: its real bridge and its real update coordinator over the real server, with a made-up feed. */
async function beDesk() {
  const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const { createTerminalBridge } = await load("electron/terminal-bridge.mjs");
  const { createUpdaterCoordinator } = await load("electron/updater-coordinator.mjs");
  const say = (type, more = {}) => process.connected && process.send({ type, ...more });
  const newer = cfg.latest !== cfg.version;
  let server, token, state = { status: "idle" };
  const feed = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      feed.emit("checking-for-update");
      if (existsSync(cfg.feedDown)) { const error = new Error("net::ERR_NAME_NOT_RESOLVED"); feed.emit("error", error); throw error; }
      const updateInfo = { version: cfg.latest };
      feed.emit(newer ? "update-available" : "update-not-available", updateInfo);
      return { isUpdateAvailable: newer, updateInfo };
    },
    async downloadUpdate() {
      feed.emit("update-downloaded", { version: cfg.latest });
      return ["update.exe"];
    },
  });
  const installs = [];
  const coordinator = createUpdaterCoordinator(feed, (patch) => {
    state = { ...state, checked: undefined, ...patch };
    server?.send({ type: "openmausbot:update-state", state: updater.state() });
  }, {
    background: true,
    beforeUpdate: () => fetch(`http://127.0.0.1:${cfg.port}/api/update/backup`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, redirect: "error" }),
    quitForInstall: () => say("restart"),
  });
  const updater = {
    state: () => ({ ...state, appVersion: cfg.version }),
    check: () => coordinator.check(true),
    download: () => coordinator.download(),
    install: () => { installs.push(coordinator.install()); return installs.at(-1); },
  };
  const access = await createTerminalBridge({ host: { readBot: () => null, sendBot: () => null, storage: () => null }, updater }).start();
  if (newer) await coordinator.check();
  server = spawn(process.execPath, ["--import", pathToFileURL(me).href, join(root, "server/index.ts")], {
    cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...cfg.env, RESTART_PRESS: "server", RESTART_PRESS_NET: JSON.stringify(cfg.net), OMB_TERMINAL_URL: access.url, OMB_TERMINAL_TOKEN: access.token },
  });
  process.on("message", async ({ type, who, file, ms }) => {
    if (type === "later") { later(ms); server.send({ type, ms }); }
    if (type === "still") { if (who === "server") server.send({ type, file }); else process.send({ type }, () => standStill(file)); }
    if (type === "settle") { await Promise.allSettled(installs); say("settled"); }
  });
  let stderr = "";
  server.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  server.on("message", (message) => {
    if (message?.type === "orbit:api-token") token = message.token;
    if (process.connected) process.send(message);
  });
  server.once("exit", (code) => say("server-exit", { code, stderr }));
  process.once("disconnect", () => { server.kill(); process.exit(); });
}

/** Loaded into the real server: the relay is the one on this PC, every other name is unknown, and each press is reported. */
function besideServer() {
  const { relayHost, relayPort, ca } = JSON.parse(process.env.RESTART_PRESS_NET);
  const tlsConnect = tls.connect;
  tls.connect = (...args) => (args[0]?.servername === relayHost ? tlsConnect({ ...args[0], host: "127.0.0.1", port: relayPort, ca }) : tlsConnect(...args));
  const local = (host) => ["127.0.0.1", "localhost", "::1"].includes(host);
  const unknown = (host) => Object.assign(new Error("made-up network: no " + host), { code: "ENOTFOUND" });
  const { lookup } = dns, ask = dns.promises.lookup;
  dns.lookup = (host, options, done = options) => (local(host) ? lookup(host, options, done) : process.nextTick(done, unknown(host)));
  dns.promises.lookup = async (host, options) => {
    if (host === relayHost) return { address: "127.0.0.1", family: 4 };
    if (!local(host)) throw unknown(host);
    return ask(host, options);
  };
  // The real Tailscale is never run.
  const standIn = join(root, "server/testing/tailscale-stand-in.mjs");
  for (const name of ["spawn", "execFile"]) {
    const real = childProcess[name];
    childProcess[name] = Object.assign((file, args, ...rest) => (/tailscale/i.test(file) ? real(process.execPath, [standIn, ...args], ...rest) : real(file, args, ...rest)), { [promisify.custom]: real[promisify.custom] });
  }
  for (const name of ["exec", "execSync", "execFileSync", "spawnSync"]) {
    const real = childProcess[name];
    childProcess[name] = Object.assign((file, ...rest) => { if (/tailscale/i.test(file)) throw new Error("the real Tailscale"); return real(file, ...rest); }, { [promisify.custom]: real[promisify.custom] });
  }
  process.parentPort = { on: (_, told) => process.on("message", (data) => told({ data })), postMessage: (message) => process.send?.(message) };
  const { emit } = http.Server.prototype;
  http.Server.prototype.emit = function (event, ...args) {
    if (event === "request" && args[0].method === "POST" && args[0].url === "/api/update/install") process.send?.({ type: "press" });
    if (event === "request" && args[0].headers["x-hang-up"]) args[1].setHeader("connection", "close");
    return emit.call(this, event, ...args);
  };
  process.on("message", (message) => {
    if (message?.type === "still") process.send(message, () => standStill(message.file));
    if (message?.type === "later") { later(message.ms); process.send(message); }
  });
  syncBuiltinESMExports();
}

/** The page as it ships, from the source beside this file. */
export async function bundlePage(out) {
  const require = createRequire(join(root, "package.json"));
  const { build } = require("esbuild");
  const styles = createRequire(require.resolve("@tailwindcss/vite"));
  const { compile } = await import(/* @vite-ignore */ pathToFileURL(styles.resolve("@tailwindcss/node")).href);
  const { Scanner } = await import(/* @vite-ignore */ pathToFileURL(styles.resolve("@tailwindcss/oxide")).href);
  await build({
    absWorkingDir: root, entryPoints: { main: "src/main.tsx" }, bundle: true, splitting: true, format: "esm", jsx: "automatic", minify: true, outdir: join(out, "assets"), logLevel: "error",
    alias: { "@": join(root, "src") }, external: ["/fonts/*"],
    loader: Object.fromEntries([".svg", ".webp", ".mp4", ".png", ".jpg", ".woff2", ".wasm", ".mp3", ".wav"].map((kind) => [kind, "file"])),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": JSON.stringify({ PROD: true, DEV: false, MODE: "production", BASE_URL: "/" }), "import.meta.glob": "Object" },
    plugins: [{ name: "styles", setup: (b) => b.onLoad({ filter: /\.css$/ }, async ({ path }) => {
      const css = readFileSync(path, "utf8");
      if (!/tailwindcss|@theme|@apply|@utility/.test(css)) return { contents: css, loader: "css" };
      const compiler = await compile(css, { base: dirname(path), onDependency() {} });
      return { contents: compiler.build(new Scanner({ sources: [{ base: join(root, "src"), pattern: "**/*", negated: false }] }).scan()), loader: "css", resolveDir: dirname(path) };
    }) }, { name: "queries", setup: (b) => {
      b.onResolve({ filter: /\?(url|raw|worker|inline)$/ }, ({ path }) => ({ path, namespace: "query" }));
      b.onLoad({ filter: /.*/, namespace: "query" }, () => ({ contents: "export default class { postMessage() {} addEventListener() {} terminate() {} }", loader: "js" }));
    } }],
  });
  cpSync(join(root, "public"), out, { recursive: true });
  writeFileSync(join(out, "index.html"), readFileSync(join(root, "index.html"), "utf8").replace("/src/main.tsx", "/assets/main.js").replace("</head>", '<link rel="stylesheet" href="/assets/main.css"></head>'));
}

/** One stretch of network that can fail without either end being told. */
async function wire(to, delay) {
  const lines = new Set();
  let refused = false, waiting;
  const server = createServer({ allowHalfOpen: true }, (a) => {
    a.on("error", () => {});
    if (refused) return a.destroy();
    const b = connect({ port: to, host: "127.0.0.1", allowHalfOpen: true });
    const line = { a, b, dead: false };
    lines.add(line);
    for (const [from, into] of [[a, b], [b, a]]) {
      const pass = (step) => { if (waiting) waiting.push(() => pass(step)); else if (!line.dead && !into.destroyed) step(); };
      from.on("data", (chunk) => (delay ? setTimeout(pass, delay, () => into.write(chunk)) : pass(() => into.write(chunk))));
      from.on("end", () => pass(() => into.end()));
      from.on("error", () => into.destroy());
      from.on("close", () => { if (line.dead) return; lines.delete(line); into.destroy(); });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => { for (const { a, b } of lines) { a.destroy(); b.destroy(); } lines.clear(); };
  return {
    port: server.address().port, lines,
    /** What is open goes silent for good, a new connection works. */
    lose: () => { for (const line of lines) line.dead = true; },
    /** Everything sent waits on the way until `pass`. */
    hold: () => { waiting ??= []; },
    pass: () => { const late = waiting ?? []; waiting = undefined; for (const step of late) step(); },
    /** Both ends are told, and nobody gets in until `refuse(false)`. */
    cut,
    refuse: (on) => { refused = on; if (on) cut(); },
    close: () => { server.close(); cut(); },
  };
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const bare = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() });
const answer = (child) => new Promise((resolve, reject) => {
  const failed = (code) => reject(new Error("exit " + code));
  child.once("exit", failed).once("message", (message) => { child.off("exit", failed); resolve(message); });
});

export async function startRelay() {
  const child = fork(me, [], { execArgv: ["--experimental-transform-types", "--disable-warning=ExperimentalWarning"], env: { ...bare(), RESTART_PRESS: "relay" }, stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const { port, base, ca } = await answer(child);
  let turn = Promise.resolve();
  const admit = (data, tail) => (turn = turn.then(() => { const told = answer(child); child.send({ data, tail }); return told; }));
  return { port, base, ca, admit, close: () => child.disconnect() };
}

/** The far PC "Shop PC" with an update ready. `direct`: over Tailscale instead of the relay. `delay`: ms each way. */
export async function startPc(relay, ui, { version, latest, direct = false, delay = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "restart-press-")), tail = `shop${(shops += 1)}.tail1234.ts.net`;
  const home = join(dir, "home"), data = join(home, "data"), tailscale = join(dir, "tailscale"), sync = join(dir, "sync");
  for (const each of [data, tailscale, sync]) mkdirSync(each, { recursive: true });
  const port = await freePort();
  const still = join(dir, "still"), feedDown = join(dir, "feed-down");
  const put = (file, value) => writeFileSync(file, JSON.stringify(value));
  put(join(data, "config.json"), { instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } }, ...(!direct && { phoneRelay: { base: relay.base, enabled: true, acmeDirectories: ["https://127.0.0.1:1/directory"] } }) });
  put(join(data, "profile-sync.json"), { workspaceId: "ws-test", deviceId: "shop", folder: sync, syncChats: false });
  put(join(data, "remote-key.json"), { key: "1".repeat(64) });
  put(join(data, "bots.json"), [{ id: "harbor", threadId: "harbor-thread", name: "Harbor", title: "", description: "", notifications: false, color: "purple", unread: false, modelSelection: { instanceId: "ghost", model: "ghost" }, resumeCursors: {}, computer: "off" }]);
  put(join(data, "messages-harbor-thread.json"), [{ id: "one", role: "bot", kind: "text", at: 1, text: "A line of a made-up chat." }]);
  put(join(tailscale, "status.json"), { BackendState: "Running", Self: { DNSName: tail + ".", UserID: 7, CapMap: { https: null } }, User: { 7: { LoginName: "owner@example.invalid" } }, Peer: {} });
  put(join(tailscale, "serve.json"), { TCP: { 443: { HTTPS: true } }, Web: { [tail + ":443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:" + port } } } } });
  const { host, seal } = await relay.admit(data, tail);
  // Tailscale Serve speaks HTTP/2 with a browser and adds who asks.
  const serve = !direct ? undefined : http2.createSecureServer({ ...seal, allowHTTP1: true }, (req, res) => {
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.startsWith(":")));
    const drop = () => (res.stream ?? res).destroy();
    const out = http.request({ host: "127.0.0.1", port, method: req.method, path: req.url, agent: false, headers: { ...headers, host: tail, "x-forwarded-for": "100.64.0.9", "x-forwarded-proto": "https", "x-forwarded-host": tail, "tailscale-user-login": "owner@example.invalid" } }, (from) => {
      const back = Object.fromEntries(Object.entries(from.headers).filter(([name]) => !["connection", "keep-alive", "transfer-encoding"].includes(name)));
      res.writeHead(from.statusCode, back);
      res.flushHeaders?.();
      from.pipe(res).on("error", drop);
    }).on("error", drop);
    res.on("close", () => out.destroy());
    req.pipe(out);
  });
  if (serve) await new Promise((resolve) => serve.listen(0, "127.0.0.1", resolve));
  const near = await wire(serve ? serve.address().port : relay.port, delay), far = await wire(relay.port, 0);

  let desk, token;
  const events = [], looks = new Set();
  const until = (type, from = 0) => new Promise((resolve) => {
    const look = () => { const hit = events.slice(from).find((event) => event.type === type); if (hit) { looks.delete(look); resolve(hit); } };
    looks.add(look);
    look();
  });
  const ask = async (method, path) => (await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(method === "POST" && { body: "{}" }) })).json();
  async function start(runs = version) {
    const config = join(dir, "desk.json"), from = events.length;
    put(config, { port, version: runs, latest, feedDown, net: { relayHost: "relay." + relay.base, relayPort: far.port, ca: relay.ca }, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local"),
      OMB_DATA_DIR: data, OMB_STATIC_DIR: ui, OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0", ORBIT_REMOTE_AUTO: "0", ORBIT_NO_WSL: "1", ORBIT_DEVICE_NAME: "Shop PC", GLIMMER_BASE_URL: "http://127.0.0.1:1/v1", TAILSCALE_STAND_IN: tailscale,
      ...(direct && { ORBIT_REMOTE_HOST: tail, ORBIT_RELAY: "0" }),
    } });
    desk = fork(me, [config], { execArgv: [], env: { ...bare(), RESTART_PRESS: "desk" }, stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
    desk.on("message", (message) => { events.push(message); for (const look of looks) look(); });
    token = (await Promise.race([until("orbit:api-token", from), until("server-exit", from).then(({ stderr }) => { throw new Error(stderr); })])).token;
    await expectSoon(() => fetch(`http://127.0.0.1:${port}/api/health`).then((res) => res.ok));
    await reachable();
  }
  const reachable = () => direct || expectSoon(async () => (await ask("GET", "/api/phone-relay/status")).state === "connected");
  const stop = async () => { const gone = new Promise((resolve) => desk.once("exit", resolve)); desk.kill(); await gone; };
  await start();
  const count = (type) => events.filter((event) => event.type === type).length;
  return {
    host: direct ? tail : host, near, far, until, reachable,
    presses: () => count("press"), restarts: () => count("restart"),
    /** The way in for a new page: the pairing link on the relay, the key link over Tailscale. */
    door: async () => new URL((await (direct ? ask("GET", "/api/remote-link") : ask("POST", "/api/phone/pairing"))).url),
    /** Stands still until `free`: the whole server, or the desktop part behind it. */
    still: async (who) => { const from = events.length; writeFileSync(still, ""); desk.send({ type: "still", who, file: still }); await until("still", from); },
    free: () => rmSync(still, { force: true }),
    /** That PC slept: what was open to it is dead, and it is on the relay again over a new connection. */
    async nap() {
      const [control] = far.lines;
      far.lose();
      control.a.destroy();
      await expectSoon(async () => (await ask("GET", "/api/phone-relay/status")).state !== "connected");
      await reachable();
    },
    /** `ms` went by on that PC's clock. */
    async later(ms) { const from = events.length; desk.send({ type: "later", ms }); await until("later", from); },
    feedDown: () => writeFileSync(feedDown, ""),
    /** The real end of an update: Wink closes and stands there again as the new version. */
    async comeBack() { await stop(); await start(latest); },
    /** Every press that got to the desktop part is done with. */
    async settled() { await ask("GET", "/api/update/state"); const from = events.length; desk.send({ type: "settle" }); await until("settled", from); },
    async close() { rmSync(still, { force: true }); await stop(); near.close(); far.close(); serve?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); },
  };
}

async function expectSoon(ready) {
  while (!(await ready().catch(() => false))) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** Runs in the page: what the person sees in the Updates row and in the notices, each time it changes. */
export function watchRow() {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", "en");
  const looks = [];
  window.presses = [];
  const look = () => {
    const title = [...document.querySelectorAll("div")].find((el) => !el.children.length && el.textContent === "Updates");
    const card = title?.parentElement?.parentElement, button = card?.querySelector("button");
    const notes = [...document.querySelectorAll("[role=alert],[role=status]")].map((el) => el.innerText.trim()).filter((text) => text && !/reconnecting/i.test(text));
    return { words: title?.nextElementSibling?.innerText ?? "", button: button?.innerHTML ?? "", off: !button || button.disabled || button.getAttribute("aria-disabled") === "true", busy: button?.getAttribute("aria-busy") ?? "", notes: notes.join(" | ") };
  };
  const note = () => { const now = look(); if (JSON.stringify(now) !== JSON.stringify(looks.at(-1)?.now)) looks.push({ at: performance.now(), now }); };
  new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  addEventListener("click", (event) => {
    if (!event.target.closest?.("button")?.innerText.startsWith("Restart Wink on")) return;
    note();
    window.presses.push({ at: performance.now(), before: looks.at(-1).now });
  }, true);
  window.row = look;
  /** ms from press number `n` until something looked different, Infinity while nothing does. */
  window.seenAfter = (n = 0) => {
    const { at, before } = window.presses[n];
    return (looks.find((each) => each.at > at && JSON.stringify(each.now) !== JSON.stringify(before))?.at ?? Infinity) - at;
  };
  /** All the words of the row and the notices since the first press. */
  window.said = () => looks.filter(({ at }) => at > window.presses[0]?.at).map(({ now }) => now.words + (now.notes && " | " + now.notes));
  /** The row has looked for a second as it did before the last press. */
  window.untouched = () => {
    const { at, before } = window.presses.at(-1);
    return JSON.stringify(look()) === JSON.stringify(before) && performance.now() - Math.max(at, looks.at(-1).at) > 1000;
  };
  /** Words that are neither the untouched row nor "restarting", with a button that can be pressed again. */
  window.told = (n = 0) => {
    const { words, notes, off } = look(), { before } = window.presses[n];
    return !off && (words !== before.words || notes !== before.notes) && !/restarting/i.test(words);
  };
}
